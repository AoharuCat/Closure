// Consolidated M3a (nativeChapterCancelCloseout, nativeChapterCancelledOwner,
// nativeChapterCheckpoint, nativeChapterResumableCloseout, nativeChapterSourceReceipt): zero mocks.
import { createHash } from 'node:crypto';
import '../../main/ipc/modelGatewayIpc';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  messagesForScript,
  openDurableNativeWorkflow,
} from '../durableGatewayNativeWorkflowFixture';
import {
  __clearDurableRunBridgeForTest,
  getDurableRunBridge,
  RunStateStore,
  setTaskSlotResolver,
} from '@closure/desktop-agent';
import type { GenerationMessage, PiNativeOperationRef } from '@closure/shared-contracts';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import * as writerNode from '../../../../agent/src/nodes/writer-node';
import type { GenerateFn } from '../../../../agent/src/nodes/llm-node';
import { runChain } from '../../../../agent/src/runtime/chainRunner';
import type { ChainNodeDef } from '../../../../agent/src/contracts/run';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { CLOSURE_PI_HOST_SCHEMA_VERSION } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { createNativeChapterCheckpointStore } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterCheckpoint';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { PREPARATION_ORIGIN_MEMO } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import {
  qualifyNativeAcceptedToolProducer,
  readNativeCancelledChapterOwner,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import type { BetterSqliteTransactionContext } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  observeNativeChapterCreativeSource,
  readNativeChapterProjectDocument,
  readNativeChapterSourceReceiptsInTx,
  type NativeChapterSourceOccurrenceRow,
  type NativeChapterSourceReceipt,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { rmBestEffort } from './piDurableFixture';
describe('nativeChapterCancelCloseout', () => {
  const cleanup: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanup.length) await cleanup.pop()!();
    setTaskSlotResolver(undefined);
  });
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };

  describe('native chapter cancellation closeout', () => {
    it('keeps reused tool call IDs attached to their nearest preceding assistant occurrence', () => {
      const messages: GenerationMessage[] = [
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'reused', name: 'first-tool', arguments: '{"step":1}' }],
        },
        { role: 'tool', content: 'first result', toolCallId: 'reused' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'reused', name: 'second-tool', arguments: '{"step":2}' }],
        },
        { role: 'tool', content: 'second result', toolCallId: 'reused' },
      ];
      const projected = messagesForScript(messages);
      expect(projected[1].toolResults).toEqual([
        { toolCallId: 'reused', toolName: 'first-tool', output: 'first result' },
      ]);
      expect(projected[3].toolResults).toEqual([
        { toolCallId: 'reused', toolName: 'second-tool', output: 'second result' },
      ]);
    });

    it('still refuses a tool result without an exact preceding call', () => {
      expect(() =>
        messagesForScript([{ role: 'tool', content: 'foreign result', toolCallId: 'foreign' }]),
      ).toThrow('no exact call');
    });

    it('aborts instead of pausing when Stop arrives during an already-started draft archive', async () => {
      const path = mkdtempSync(join(tmpdir(), 'native-cancel-during-archive-'));
      const abort = new AbortController();
      const archiveEntered = deferred();
      const releaseArchive = deferred();
      const writeArchive = writerNode.writeDraftCheckpointArchive;
      const archive = vi
        .spyOn(writerNode, 'writeDraftCheckpointArchive')
        .mockImplementationOnce(async (...args) => {
          const file = await writeArchive(...args);
          archiveEntered.resolve();
          await releaseArchive.promise;
          return file;
        });
      const f = await openDurableNativeWorkflow(path, async (_messages, system) => {
        if (system.includes('规划审核'))
          return {
            content: '{"verdict":"pass","summary":"Owned plan","findings":[]}',
            finishReason: 'stop',
          };
        return {
          content:
            '{"title":"Owned draft","text":"Owned pre-cancel draft archive.","wordCount":5,"chapterId":"ep1"}',
          finishReason: 'stop',
        };
      });
      cleanup.push(async () => {
        releaseArchive.resolve();
        archive.mockRestore();
        await f.close();
        closeDb(path);
        rmBestEffort(path);
      });
      const parent = f.runtime.createSession({ agentName: 'creative-director', projectPath: path });
      const artifacts = {
        scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
        chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Owned archive cancellation' } },
        settings_context: 'Owned settings',
        promise_registry: { promises: [], beats: [], version: 0 },
      };
      await f.prepare(parent.id, artifacts);
      const onAccept = vi.fn();
      const running = f.runtime.runChapterChain(parent.id, artifacts, {
        abort: abort.signal,
        mode: { pauseStages: ['draft'], escalateMode: 'ask' },
        onAccept,
      });
      try {
        await archiveEntered.promise;
        const beforeCancel = f.gatewayDispatches.length;
        abort.abort(new Error('owned Stop during draft archive'));
        releaseArchive.resolve();
        expect(await running).toMatchObject({ status: 'aborted' });
        expect(archive).toHaveBeenCalledTimes(1);
        expect(onAccept).not.toHaveBeenCalled();
        expect(f.gatewayDispatches).toHaveLength(beforeCancel);
        const directory = join(path, '.closure/chapter-archive', writerNode.archiveDirName('ep1'));
        expect(readdirSync(directory).filter((name) => /^draft-v\d+\.md$/.test(name))).toEqual([
          'draft-v1.md',
        ]);
      } finally {
        releaseArchive.resolve();
        await running.catch(() => undefined);
      }
    });

    it('never retries a failed draft archive after the aborted commit returns late', async () => {
      const path = mkdtempSync(join(tmpdir(), 'native-cancel-late-archive-'));
      const abort = new AbortController();
      const terminalEntered = deferred();
      const releaseTerminal = deferred();
      const terminalReturned = deferred();
      const lateArchiveCompleted = deferred();
      let dispatchesAtCancel: number | undefined;
      const writeArchive = writerNode.writeDraftCheckpointArchive;
      const archive = vi
        .spyOn(writerNode, 'writeDraftCheckpointArchive')
        .mockImplementation(async (...args) => {
          try {
            return await writeArchive(...args);
          } finally {
            lateArchiveCompleted.resolve();
          }
        })
        .mockImplementationOnce(async () => {
          dispatchesAtCancel = f.gatewayDispatches.length;
          abort.abort(new Error('owned-cancel-after-failed-draft-archive'));
          return null;
        });
      const f = await openDurableNativeWorkflow(path, async (_messages, system) => {
        if (system.includes('规划审核'))
          return {
            content: '{"verdict":"pass","summary":"Owned plan","findings":[]}',
            finishReason: 'stop',
          };
        if (system.includes('Reader-Audit')) throw new Error('post-cancel audit must not dispatch');
        return {
          content:
            '{"title":"Owned draft","text":"Owned draft must not be archived after cancellation.","wordCount":9,"chapterId":"ep1"}',
          finishReason: 'stop',
        };
      });
      cleanup.push(async () => {
        releaseTerminal.resolve();
        archive.mockRestore();
        await f.close();
        closeDb(path);
        rmBestEffort(path);
      });
      const persist = f.ports.persistNativeChapterCheckpoint!;
      let held = false;
      f.ports.persistNativeChapterCheckpoint = async (input) => {
        const result = await persist(input);
        if ((input.snapshot as { status: string }).status === 'aborted' && !held) {
          held = true;
          terminalEntered.resolve();
          await releaseTerminal.promise;
          terminalReturned.resolve();
        }
        return result;
      };
      const parent = f.runtime.createSession({ agentName: 'creative-director', projectPath: path });
      const artifacts = {
        scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
        chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Owned late checkpoint' } },
        settings_context: 'Owned settings',
        promise_registry: { promises: [], beats: [], version: 0 },
      };
      await f.prepare(parent.id, artifacts);
      const running = f.runtime.runChapterChain(parent.id, artifacts, {
        abort: abort.signal,
        mode: { pauseStages: [], escalateMode: 'ask' },
      });
      try {
        await terminalEntered.promise;
        const summary = await running;
        expect(summary).toMatchObject({
          status: 'aborted',
          errors: ['chapter-abort-checkpoint-timeout'],
        });
        expect(archive).toHaveBeenCalledTimes(1);
        expect(f.gatewayDispatches).toHaveLength(dispatchesAtCancel!);
        releaseTerminal.resolve();
        await terminalReturned.promise;
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (archive.mock.calls.length > 1) await lateArchiveCompleted.promise;
        expect(archive).toHaveBeenCalledTimes(1);
        expect(f.gatewayDispatches).toHaveLength(dispatchesAtCancel!);
        const directory = join(path, '.closure/chapter-archive', writerNode.archiveDirName('ep1'));
        expect(
          existsSync(directory)
            ? readdirSync(directory).filter((name) => /^draft-v\d+\.md$/.test(name))
            : [],
        ).toEqual([]);
      } finally {
        releaseTerminal.resolve();
        await running.catch(() => undefined);
      }
    }, 20_000);

    it.each(['forward', 'cold'] as const)(
      '%s closeout of a real cancelled parent tool preserves the original ledger',
      async (mode) => {
        const path = mkdtempSync(join(tmpdir(), 'native-parent-cancel-'));
        allowPath(path);
        const abort = new AbortController();
        const modelEntered = deferred();
        const finishModel = deferred();
        let parentCalls = 0;
        let fresh = false;
        const respond: Parameters<typeof openDurableNativeWorkflow>[1] = async (
          _messages,
          system,
          _tools,
          signal,
        ) => {
          if (parentCalls++ === 0)
            return {
              content: '',
              finishReason: 'tool_use',
              toolCalls: [
                { id: 'exact-write', name: 'write_chapter', arguments: '{"episodeId":"ep1"}' },
              ],
            };
          if (system.includes('规划审核'))
            return {
              content: '{"verdict":"pass","summary":"Owned plan","findings":[]}',
              finishReason: 'stop',
            };
          if (fresh) return { content: 'Owned fresh parent completed', finishReason: 'stop' };
          modelEntered.resolve();
          await finishModel.promise;
          throw signal.reason ?? new DOMException('Owned late provider cancellation', 'AbortError');
        };
        const f = await openDurableNativeWorkflow(path, respond);
        cleanup.push(async () => {
          abort.abort();
          await f.close();
          closeDb(path);
          revokePath(path);
          rmBestEffort(path);
        });
        let checkpointFailure: string | undefined;
        const originalPersist = f.ports.persistNativeChapterCheckpoint!;
        f.ports.persistNativeChapterCheckpoint = async (input) => {
          try {
            if (mode === 'cold' && (input.snapshot as { status: string }).status === 'aborted')
              throw new Error('owned disk commit refusal');
            if (mode === 'forward' && (input.snapshot as { status: string }).status === 'aborted') {
              await expect(
                f.host.ports.readNativeChapterCheckpoint!({
                  projectPath: path,
                  parentSessionId: input.parentSessionId,
                  forCancellation: true,
                }),
              ).rejects.toThrow();
              await expect(
                originalPersist({
                  ...input,
                  snapshot: {
                    ...(input.snapshot as Record<string, unknown>),
                    runId: 'caller-invented-capture',
                  },
                }),
              ).rejects.toThrow();
            }
            return await originalPersist(input);
          } catch (error) {
            const db = new Database(join(path, '.closure/runtime/pi-durable.sqlite'), {
              readonly: true,
            });
            try {
              checkpointFailure = `${error instanceof Error ? error.message : 'non-error'} ${JSON.stringify(db.prepare("SELECT id,json_extract(record,'$.kind') kind,json_extract(record,'$.abortRequested') aborted,json_extract(record,'$.state.status') state,json_extract(record,'$.state.outcome.status') outcome FROM tasks ORDER BY id LIMIT 64").all())}`;
            } finally {
              db.close();
            }
            throw error;
          }
        };
        const parent = f.runtime.createSession({
          agentName: 'creative-director',
          projectPath: path,
        });
        const roles = Object.fromEntries(
          (
            [
              'dispatch',
              'plan-review',
              'writer-draft',
              'writer-selfcheck',
              'review-judge',
              'multi-review',
              'revision-guard',
              'route-judge',
              'extraction',
            ] as const
          ).map((slot) => [
            slot,
            { slot, permissionMode: 'suggest' as const, toolCandidates: [], maxRounds: 50 },
          ]),
        );
        const capture = captureNativeOperation(
          { projectPath: path, roles, runPlan: { planId: 'owned-parent-cancellation' } },
          () => ({ ceilingTokens: 1_000_000 }),
        );
        let chainResult: unknown;
        const chainFinished = deferred();
        const root = f.host.ports.runNativeTurn(
          {
            projectPath: path,
            sessionId: parent.id,
            requestId: 'original-parent',
            modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
            systemPrompt: 'OWNED_PARENT_TOOL_DRIVER',
            userContent: 'Owned author request',
            tools: [
              {
                id: 'write_chapter',
                description: 'Owned exact chapter',
                parametersJson: {
                  type: 'object',
                  properties: { episodeId: { type: 'string' } },
                  required: ['episodeId'],
                },
              },
            ],
            permissionMode: 'suggest',
            maxRounds: 5,
            operationCapture: capture,
            abort: abort.signal,
            onEvent: () => undefined,
          },
          async (call) => {
            try {
              chainResult = await f.runtime.runChapterChain(
                parent.id,
                {
                  scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
                  chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Exact original' } },
                  chapter_brief: { episodeId: 'ep1', goal: 'Exact original' },
                  settings_context: 'Owned',
                  promise_registry: { promises: [], beats: [], version: 0 },
                },
                {
                  abort: abort.signal,
                  nativeOperation: {
                    original: {
                      sessionId: parent.id,
                      originalRequestId: 'original-parent',
                      toolOccurrence: {
                        kind: 'live-tool',
                        sourceMessageId: call.sourceMessageId!,
                        callId: call.callId,
                        callIndex: call.callIndex!,
                        toolName: 'write_chapter',
                      },
                    },
                    basis: {
                      version: 1,
                      project: readNativeChapterProjectDocument(path),
                      style: { state: 'absent' },
                      world: { state: 'absent' },
                      priorChapters: [],
                    },
                  },
                },
              );
              return { output: 'Owned interrupted chapter' };
            } finally {
              chainFinished.resolve();
            }
          },
        );
        await Promise.race([
          modelEntered.promise,
          root.then((result) => {
            throw new Error(`parent finished before scripted model: ${JSON.stringify(result)}`);
          }),
        ]);
        const dispatchesAtCancel = f.gatewayDispatches.length;
        abort.abort(new Error('owned-native-parent-cancel'));
        finishModel.resolve();
        await root;
        await chainFinished.promise;
        expect(chainResult).toMatchObject({ status: 'aborted' });
        expect(f.gatewayDispatches).toHaveLength(dispatchesAtCancel);
        const db = new Database(join(path, '.closure/runtime/pi-durable.sqlite'));
        try {
          const row = db
            .prepare('SELECT * FROM closure_pi_chapter_current WHERE parent_session_id=?')
            .get(parent.id) as { status: string; run_id: string };
          expect(row.status, checkpointFailure).toBe(mode === 'cold' ? 'running' : 'terminal');
          const ledger = db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
          const read = {
            projectPath: path,
            parentSessionId: parent.id,
            expectedRunId: row.run_id,
            forCancellation: true as const,
          };
          let active = f;
          if (mode === 'cold') {
            expect(chainResult).toMatchObject({ errors: ['chapter-abort-checkpoint-failed'] });
            await f.close();
            evictSession(parent.id);
            const next = await openDurableNativeWorkflow(path, respond);
            cleanup.push(next.close);
            active = next;
            expect(active.runtime.getSession(parent.id, path)?.id).toBe(parent.id);
            expect(active.gatewayDispatches).toHaveLength(0);
            const version = db
              .prepare(
                'SELECT binding_hash FROM closure_pi_chapter_checkpoints WHERE run_id=? ORDER BY revision DESC LIMIT 1',
              )
              .get(row.run_id) as { binding_hash: string };
            db.prepare(
              'UPDATE closure_pi_chapter_checkpoints SET binding_hash=? WHERE run_id=?',
            ).run('0'.repeat(64), row.run_id);
            await expect(active.host.ports.readNativeChapterCheckpoint!(read)).rejects.toThrow(
              'original-changed',
            );
            expect(
              db
                .prepare('SELECT status FROM closure_pi_chapter_current WHERE parent_session_id=?')
                .get(parent.id),
            ).toEqual({ status: 'running' });
            db.prepare(
              'UPDATE closure_pi_chapter_checkpoints SET binding_hash=? WHERE run_id=?',
            ).run(version.binding_hash, row.run_id);
          }
          const host = active.host;
          const closed = await host.ports.readNativeChapterCheckpoint!(read);
          expect(closed?.snapshot).toMatchObject({ status: 'aborted' });
          expect(
            db
              .prepare('SELECT status FROM closure_pi_chapter_current WHERE parent_session_id=?')
              .get(parent.id),
          ).toEqual({ status: 'terminal' });
          for (const status of ['completed', 'error', 'blocked']) {
            await expect(
              host.ports.persistNativeChapterCheckpoint!({
                projectPath: path,
                parentSessionId: parent.id,
                operation: closed!.operation,
                previous: closed!.ref,
                snapshot: { ...(closed!.snapshot as Record<string, unknown>), status },
              }),
            ).rejects.toThrow('cancelled-owner-closeout-only');
          }
          const snapshot = closed!.snapshot as { artifacts: Record<string, unknown> };
          await expect(
            host.ports.persistNativeChapterCheckpoint!({
              projectPath: path,
              parentSessionId: parent.id,
              operation: closed!.operation,
              previous: closed!.ref,
              snapshot: {
                ...(closed!.snapshot as Record<string, unknown>),
                artifacts: { ...snapshot.artifacts, forged: true },
              },
            }),
          ).rejects.toThrow('cancelled-owner-snapshot-changed');
          await expect(
            host.ports.persistNativeChapterCheckpoint!({
              projectPath: path,
              parentSessionId: parent.id,
              operation: closed!.operation,
              previous: closed!.ref,
              snapshot: { ...(closed!.snapshot as Record<string, unknown>), status: 'running' },
            }),
          ).rejects.toThrow();
          expect(db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all()).toEqual(
            ledger,
          );
          if (mode === 'cold') expect(active.gatewayDispatches).toHaveLength(0);
          {
            fresh = true;
            parentCalls = 0;
            let freshSummary: unknown;
            const freshCapture = captureNativeOperation(
              { projectPath: path, roles, runPlan: { planId: 'owned-fresh-author-plan' } },
              () => ({ ceilingTokens: 1_000_000 }),
            );
            const result = await host.ports.runNativeTurn(
              {
                projectPath: path,
                sessionId: parent.id,
                requestId: 'fresh-author-after-stop',
                modelRef: { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' },
                systemPrompt: 'OWNED_PARENT_TOOL_DRIVER',
                userContent: 'Fresh explicit author request',
                tools: [
                  {
                    id: 'write_chapter',
                    description: 'Owned exact chapter',
                    parametersJson: {
                      type: 'object',
                      properties: { episodeId: { type: 'string' } },
                      required: ['episodeId'],
                    },
                  },
                ],
                permissionMode: 'suggest',
                maxRounds: 5,
                operationCapture: freshCapture,
                abort: new AbortController().signal,
                onEvent: () => undefined,
              },
              async (call) => {
                const original = {
                  sessionId: parent.id,
                  originalRequestId: 'fresh-author-after-stop',
                  toolOccurrence: {
                    kind: 'live-tool' as const,
                    sourceMessageId: call.sourceMessageId,
                    callId: call.callId,
                    callIndex: call.callIndex,
                    toolName: 'write_chapter',
                  },
                };
                expect(
                  await active.runtime.prepareChapterContinuation(
                    parent.id,
                    { episodeId: 'ep1' },
                    original,
                  ),
                ).toBeUndefined();
                freshSummary = await active.runtime.runChapterChain(
                  parent.id,
                  {
                    scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
                    chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Fresh author plan' } },
                    settings_context: 'Owned',
                    promise_registry: { promises: [], beats: [], version: 0 },
                  },
                  {
                    mode: { pauseStages: ['brief'], escalateMode: 'ask' },
                    nativeOperation: {
                      original,
                      basis: {
                        version: 1,
                        project: readNativeChapterProjectDocument(path),
                        style: { state: 'absent' },
                        world: { state: 'absent' },
                        priorChapters: [],
                      },
                    },
                  },
                );
                return { output: 'Fresh chapter paused normally' };
              },
            );
            expect(result.status, JSON.stringify(result)).toBe('completed');
            expect(freshSummary).toMatchObject({ status: 'paused' });
            expect(
              db
                .prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid')
                .all()
                .slice(0, ledger.length),
            ).toEqual(ledger);
          }
        } finally {
          db.close();
        }
      },
    );

    it('does not settle the owning chain before the original terminal checkpoint commits', async () => {
      const path = mkdtempSync(join(tmpdir(), 'native-cancel-closeout-'));
      const abort = new AbortController();
      const terminalEntered = deferred();
      const releaseTerminal = deferred();
      let dispatchesAtCancel: number | undefined;
      const f = await openDurableNativeWorkflow(path, async (_messages, system) => {
        if (system.includes('规划审核'))
          return {
            content: JSON.stringify({ verdict: 'pass', summary: 'Owned plan', findings: [] }),
            finishReason: 'stop',
          };
        dispatchesAtCancel = f.gatewayDispatches.length;
        abort.abort(new Error('owned-parent-native-cancelled'));
        throw new DOMException('owned model interrupted', 'AbortError');
      });
      cleanup.push(async () => {
        releaseTerminal.resolve();
        await f.close();
        closeDb(path);
        rmBestEffort(path);
      });
      const persist = f.ports.persistNativeChapterCheckpoint!;
      f.ports.persistNativeChapterCheckpoint = async (input) => {
        if ((input.snapshot as { status: string }).status === 'aborted') {
          terminalEntered.resolve();
          await releaseTerminal.promise;
        }
        return persist(input);
      };
      const parent = f.runtime.createSession({ agentName: 'creative-director', projectPath: path });
      const artifacts = {
        scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
        chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Keep exact artifacts' } },
        settings_context: 'Owned settings',
        promise_registry: { promises: [], beats: [], version: 0 },
      };
      await f.prepare(parent.id, artifacts);
      let terminalNotified = false;
      const running = f.runtime.runChapterChain(parent.id, artifacts, {
        abort: abort.signal,
        mode: { pauseStages: [], escalateMode: 'ask' },
        emitChainEvent: (event) => {
          if (event.type === 'chain-node-done' && event.data.status === 'aborted')
            terminalNotified = true;
        },
      });
      await terminalEntered.promise;
      const db = new Database(join(path, '.closure/runtime/pi-durable.sqlite'), { readonly: true });
      try {
        expect(
          db
            .prepare('SELECT status FROM closure_pi_chapter_current WHERE parent_session_id=?')
            .get(parent.id),
        ).toEqual({ status: 'running' });
        expect(terminalNotified).toBe(false);
        releaseTerminal.resolve();
        expect((await running).status).toBe('aborted');
        expect(f.gatewayDispatches).toHaveLength(dispatchesAtCancel!);
        expect(
          db
            .prepare('SELECT status FROM closure_pi_chapter_current WHERE parent_session_id=?')
            .get(parent.id),
        ).toEqual({ status: 'terminal' });
      } finally {
        releaseTerminal.resolve();
        await running.catch(() => undefined);
        db.close();
      }
    });
  });
});

describe('nativeChapterCancelledOwner', () => {
  function original() {
    const params = { episodeId: 'owned-episode' };
    const hash = canonicalJsonHash(params);
    return {
      conversationId: '2',
      originalRequestId: 'author-original',
      submissionId: 3,
      inputEntryId: 4,
      taskId: 5,
      toolTaskId: 7,
      paramsHash: hash,
      callArgumentsHash: hash,
      occurrence: {
        kind: 'live-tool' as const,
        sourceMessageId: 'pi@6',
        callId: 'original-call',
        callIndex: 0,
        toolName: 'write_chapter',
      },
      preparedOrigin: {
        version: 1,
        conversationId: 2,
        submissionId: 3,
        requestId: 'author-original',
        inputEntryId: 4,
        taskId: 5,
      },
      submission: {
        id: 3,
        type: 'input',
        status: 'placed',
        entry: 4,
        conversationId: 2,
        requestId: 'author-original',
      },
      inputEntry: { id: 4, kind: 'pi.user', conversationId: 2 },
      assistant: {
        id: 6,
        kind: 'pi.assistant',
        byTaskId: 5,
        conversationId: 2,
        model: [
          {
            role: 'assistant',
            content: [
              { type: 'toolCall', id: 'original-call', name: 'write_chapter', arguments: params },
            ],
          },
        ],
      },
      generation: {
        id: 5,
        kind: 'pi.generation',
        conversationId: 2,
        abortRequested: true,
        state: { status: 'terminal', outcome: { status: 'aborted' } },
      },
      tool: {
        id: 7,
        kind: 'pi.tool',
        owner: 5,
        conversationId: 2,
        abortRequested: true,
        input: { assistant: 6, callId: 'original-call' },
        state: { status: 'terminal', outcome: { status: 'aborted' } },
      },
      result: undefined,
    };
  }

  describe('cancelled chapter metadata witness is never execution authority', () => {
    it('proves exact cancelled original facts while the ordinary accepted-tool path still refuses', () => {
      const input = original();
      expect(readNativeCancelledChapterOwner(input)).toEqual({ kind: 'cancelled-chapter-owner' });
      expect(() => qualifyNativeAcceptedToolProducer(input)).toThrow(
        'accepted-tool-generation-unavailable',
      );
    });

    it('keeps the forward running-tool state separate from the cold terminal-only reader', () => {
      const input = original();
      input.tool.state.status = 'running';
      expect(() => readNativeCancelledChapterOwner(input)).toThrow(
        'cancelled-chapter-owner-unavailable',
      );
      expect(readNativeCancelledChapterOwner(input, true)).toEqual({
        kind: 'cancelled-chapter-owner',
      });
      expect(() => qualifyNativeAcceptedToolProducer(input)).toThrow();
      input.tool.abortRequested = false;
      expect(() => readNativeCancelledChapterOwner(input, true)).toThrow();
    });

    it.each(['valid', 'assistant', 'tool-list', 'memo', 'abort'] as const)(
      'forward waiting/tools %s preserves exact cancelled capture facts',
      (kind) => {
        const input = original();
        const generation = {
          ...input.generation,
          state: { status: 'waiting', checkpoint: { phase: 'tools', assistant: 6, tools: [7] } },
          memos: { [PREPARATION_ORIGIN_MEMO]: { ...input.preparedOrigin } },
        };
        const candidate = {
          ...input,
          generation,
          tool: { ...input.tool, state: { status: 'running' } },
        };
        if (kind === 'assistant') generation.state.checkpoint.assistant++;
        if (kind === 'tool-list') generation.state.checkpoint.tools = [8];
        if (kind === 'memo') generation.memos[PREPARATION_ORIGIN_MEMO].taskId++;
        if (kind === 'abort') generation.abortRequested = false;
        expect(() => readNativeCancelledChapterOwner(candidate)).toThrow();
        if (kind === 'valid')
          expect(readNativeCancelledChapterOwner(candidate, true)).toEqual({
            kind: 'cancelled-chapter-owner',
          });
        else expect(() => readNativeCancelledChapterOwner(candidate, true)).toThrow();
      },
    );

    it.each([
      'completed',
      'error',
      'running',
      'not-abort-requested',
      'foreign-owner',
      'foreign-conversation',
      'wrong-call',
      'wrong-index',
      'wrong-assistant',
      'wrong-input',
      'wrong-submission',
      'wrong-origin',
      'different-arguments',
      'wrong-tool-name',
    ] as const)('refuses %s with no execution-shaped witness', (kind) => {
      const input = original();
      if (kind === 'completed' || kind === 'error') input.tool.state.outcome.status = kind;
      if (kind === 'running') input.tool.state.status = 'running';
      if (kind === 'not-abort-requested') input.tool.abortRequested = false;
      if (kind === 'foreign-owner') input.tool.owner++;
      if (kind === 'foreign-conversation') input.tool.conversationId++;
      if (kind === 'wrong-call') input.occurrence.callId = 'another-call';
      if (kind === 'wrong-index') input.occurrence.callIndex = 1;
      if (kind === 'wrong-assistant') input.assistant.byTaskId++;
      if (kind === 'wrong-input') input.inputEntry.id++;
      if (kind === 'wrong-submission') input.submission.requestId = 'foreign';
      if (kind === 'wrong-origin') input.preparedOrigin.taskId++;
      if (kind === 'different-arguments')
        input.assistant.model[0].content[0].arguments.episodeId = 'changed';
      if (kind === 'wrong-tool-name') input.occurrence.toolName = 'other_tool';
      expect(() => readNativeCancelledChapterOwner(input)).toThrow();
    });
  });
});

describe('nativeChapterCheckpoint', () => {
  const ref = { keyId: 'durable-chapter-fixture', modelId: 'bounded-chapter' };
  const projects: string[] = [];
  const closers: Array<() => Promise<void>> = [];
  const registrations: Array<() => void> = [];
  afterEach(async () => {
    while (closers.length) await closers.pop()!();
    while (registrations.length) registrations.pop()!();
    setTaskSlotResolver(undefined);
    __clearDurableRunBridgeForTest();
    for (const project of projects.splice(0)) {
      closeDb(project);
      rmBestEffort(project);
    }
  });
  function project() {
    const path = mkdtempSync(join(tmpdir(), 'native-chapter-checkpoint-'));
    projects.push(path);
    const doc = createEmptyProjectDocument('Owned cold chapter');
    doc.meta.id = 'owned-cold-chapter';
    doc.meta.theme = 'Owned cold chapter';
    saveProject(path, doc);
    return path;
  }
  function database(path: string) {
    return new Database(join(path, '.closure', 'runtime', 'pi-durable.sqlite'));
  }
  const response: GenerateFn = async (_messages, system) => ({
    finishReason: 'stop',
    content: JSON.stringify(
      system.includes('规划审核')
        ? { verdict: 'pass', summary: '卡可写', findings: [] }
        : system.includes('路由判决')
          ? { decision: 'accept_as_truth', reason: '正文符合任务' }
          : system.includes('Reader-Audit') || system.includes('审核')
            ? { verdict: 'pass', summary: '完整', dimensions: [], reasons: [] }
            : { title: '原任务卡', text: '主角终于抵达 B 城。', wordCount: 2800, chapterId: 'ep1' },
    ),
  });

  async function openRoot(path: string, now = Date.now, cli = false) {
    setTaskSlotResolver(() => ref);
    let dispatches = 0;
    if (cli)
      registrations.push(
        registerCliProviderAdapter({
          protocol: 'claude-code-cli',
          capabilities: {
            text: true,
            closureTools: false,
            streaming: true,
            structuredOutput: false,
            vision: false,
            toolIsolation: 'verified',
            dynamicTools: 'live',
            roundLimit: 'provider',
            usage: 'turn',
            exactResume: false,
            thinkingLevels: ['off'],
          },
          discover: async () => ({
            protocol: 'claude-code-cli',
            status: 'ready',
            checkedAt: now(),
            models: [],
          }),
          runTurn: async (_input, callbacks) => {
            dispatches++;
            callbacks.onVisibleRound?.('owned-response');
            const usage = { promptTokens: 4, completionTokens: 6, totalTokens: 10 };
            callbacks.onUsage?.(usage, 'owned-response');
            return { text: 'Owned native answer', usage, usageComplete: false };
          },
          cancel: async () => undefined,
        }),
      );
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        dispatches++;
        return {
          model: ref.modelId,
          text: 'Owned native answer',
          finishReason: 'stop',
          usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
        };
      },
    });
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'owned-cold-checkpoint-responder',
      contextWindow: 4096,
      maxOutputTokens: 2048,
    });
    const host = await openClosureDialogueHost({
      projectPath: path,
      gateway,
      now,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
      ...(cli
        ? {
            qualifyExternalTurn: () => undefined,
            resolveExternalTurnMode: () => 'text-only' as const,
            resolveExternalModel: () => ({
              ...ref,
              protocol: 'claude-code-cli' as const,
              cliExecutable: 'owned-controlled-no-process',
              baseUrl: '',
              apiKey: '',
              capability: 'text' as const,
            }),
          }
        : {}),
    });
    closers.push(() => host.close());
    const root = await host.ports.runNativeOperationRoot!({
      projectPath: path,
      source: 'chapter-chain',
      invocationKey: 'chapter:parent',
      attempt: 1,
      rootCallKey: 'first#1',
      role: 'review-judge',
      userContent: 'Owned original request',
      capture: captureNativeOperation(
        {
          projectPath: path,
          roles: {
            'review-judge': { slot: 'review-judge' },
            'chain-mutation': {
              slot: 'review-judge',
              permissionMode: 'suggest',
              toolCandidates: [
                {
                  id: 'chapter_read',
                  description: 'Read an owned chapter',
                  parametersJson: {
                    type: 'object',
                    properties: { chapterId: { type: 'string' } },
                    required: ['chapterId'],
                  },
                },
              ],
            },
          },
          runPlan: { planId: 'owned-checkpoint-plan' },
        },
        () => ({ ceilingTokens: 1000000 }),
      ),
    });
    const operation = root.operation;
    const snapshot = {
      runId: 'exact-run',
      projectPath: path,
      status: 'paused',
      currentNodeId: 'brief-reviewer-agent',
      completedNodes: ['brief-reviewer-agent'],
      pendingNodes: ['draft-writer-agent'],
      artifacts: {
        native_chapter_operation: {
          source: 'chapter-chain',
          invocationKey: 'chapter:parent',
          attempt: 1,
          local: true,
          operation,
        },
        native_chain_execution: {
          version: 1,
          projectPath: path,
          parentSessionId: 'parent',
          executionKey: 'chapter:parent',
          nodes: { 'brief-reviewer-agent': { attempt: 2, completed: true } },
          loops: {},
        },
        chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Retain the original task' } },
      },
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
    };
    return { host, operation, snapshot, dispatches: () => dispatches };
  }

  describe('native-only complete chapter checkpoint', () => {
    it('persists the actual production workflow pause and cold loads it without the retired bridge', async () => {
      __clearDurableRunBridgeForTest();
      expect(getDurableRunBridge()).toBeNull();
      const path = project();
      const phaseA = await openDurableNativeWorkflow(path, response);
      closers.push(phaseA.close);
      const parent = phaseA.runtime.createSession({
        agentName: 'creative-director',
        projectPath: path,
      });
      const artifacts = {
        scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
        chapter_brief_input: {
          episodeId: 'ep1',
          brief: { goal: 'RETAIN_EXACT_COLD_BRIEF', tone: '紧张' },
        },
        settings_context: 'Frozen settings',
        promise_registry: { promises: [], beats: [], version: 0 },
      };
      await phaseA.prepare(parent.id, artifacts);
      const paused = await phaseA.runtime.runChapterChain(parent.id, artifacts, {
        mode: { pauseStages: ['brief'], escalateMode: 'ask' },
      });
      expect(paused.status, JSON.stringify(paused)).toBe('paused');
      const saved = phaseA.runtime.getChainSnapshot(parent.id)!;
      expect(saved.artifacts.chapter_brief).toBeTruthy();
      await phaseA.close();
      closers.pop();
      evictSession(parent.id);
      const resumedCalls: string[] = [];
      const phaseB = await openDurableNativeWorkflow(
        path,
        async (...args) => {
          resumedCalls.push(args[1]);
          return response(...args);
        },
        new RunStateStore(),
      );
      closers.push(phaseB.close);
      expect(phaseB.runtime.getChainSnapshot(parent.id)).toBeUndefined();
      await expect(phaseB.runtime.loadChainSnapshotForResume(parent.id, path)).rejects.toThrow(
        'expected-run-required',
      );
      const restored = await phaseB.runtime.loadChainSnapshotForResume(
        parent.id,
        path,
        paused.runId,
      );
      expect(restored).toEqual(saved);
      await expect(
        phaseB.runtime.loadChainSnapshotForResume(parent.id, path, 'foreign-run'),
      ).rejects.toThrow('run-mismatch');
      await phaseB.runtime.claimChapterSnapshotForResume(parent.id, path, paused.runId);
      const redone = await phaseB.runtime.runChapterChain(
        parent.id,
        {},
        {
          resume: { fromSnapshot: true },
          redo: { nodeId: 'draft-writer-agent', feedback: '保留原任务卡' },
          mode: { pauseStages: ['draft'], escalateMode: 'ask' },
        },
      );
      expect(redone.status, JSON.stringify(redone)).toBe('paused');
      expect(redone.runId).not.toBe(paused.runId);
      const next = await phaseB.runtime.loadChainSnapshotForResume(parent.id, path, redone.runId);
      for (const id of saved.completedNodes) expect(next?.completedNodes).toContain(id);
      expect(resumedCalls.some((system) => system.includes('规划审核'))).toBe(false);
      expect(next?.artifacts.chapter_brief_input).toEqual(saved.artifacts.chapter_brief_input);
      expect(getDurableRunBridge()).toBeNull();
      const db = database(path);
      try {
        expect(
          db.prepare('SELECT count(*) AS n FROM closure_pi_chapter_checkpoints').get(),
        ).toMatchObject({ n: expect.any(Number) });
      } finally {
        db.close();
      }
    });

    it.each(['run', 'revision', 'hash', 'project', 'parent'] as const)(
      'refuses a wrong %s locator with no new attempt or effects',
      async (kind) => {
        const path = project();
        const fixture = await openRoot(path);
        const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
          projectPath: path,
          parentSessionId: 'parent',
          operation: fixture.operation,
          snapshot: fixture.snapshot,
        });
        const changed = {
          ...exact,
          ...(kind === 'run'
            ? { runId: 'other' }
            : kind === 'revision'
              ? { revision: exact.revision + 1 }
              : kind === 'hash'
                ? { snapshotHash: '0'.repeat(64) }
                : kind === 'project'
                  ? { projectPath: `${path}-foreign` }
                  : { parentSessionId: 'other' }),
        };
        await expect(
          fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: changed }),
        ).rejects.toThrow();
        expect(fixture.dispatches()).toBe(1);
        const current = await fixture.host.ports.readNativeChapterCheckpoint!({
          projectPath: path,
          parentSessionId: 'parent',
          expectedRunId: 'exact-run',
        });
        expect(current?.ref).toEqual(exact);
      },
    );

    it('atomically consumes once, preserves immutable versions and rejects foreign/serialized claims', async () => {
      const path = project();
      const fixture = await openRoot(path);
      const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: fixture.snapshot,
      });
      const outcomes = await Promise.allSettled([
        fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
        fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
      ]);
      expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(outcomes.filter((result) => result.status === 'rejected')).toHaveLength(1);
      const successor = { ...fixture.snapshot, runId: 'successor' };
      await expect(
        fixture.host.ports.persistNativeChapterCheckpoint!({
          projectPath: path,
          parentSessionId: 'parent',
          operation: fixture.operation,
          snapshot: successor,
          claim: { kind: 'native-chapter-checkpoint-claim', abort: new AbortController().signal },
        }),
      ).rejects.toThrow('claim-untrusted');
      const successful = outcomes.find((result) => result.status === 'fulfilled');
      if (successful?.status !== 'fulfilled') throw new Error('no valid claim');
      const next = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: successor,
        claim: successful.value,
      });
      expect(next.revision).toBe(exact.revision + 1);
      await expect(
        fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
      ).rejects.toThrow('native-chapter-checkpoint-run-mismatch');
      expect(fixture.dispatches()).toBe(1);
    });

    it('refuses canceled execution while retaining the exact snapshot for cancellation inspection', async () => {
      const path = project();
      const fixture = await openRoot(path);
      const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: fixture.snapshot,
      });
      await fixture.host.ports.cancelNativeOperation!({
        operation: fixture.operation,
        reason: 'explicit author Stop',
      });
      await expect(
        fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
      ).rejects.toThrow();
      expect(fixture.dispatches()).toBe(1);
      const projection = await fixture.host.ports.readNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        expectedRunId: 'exact-run',
        forCancellation: true,
      });
      expect(projection?.snapshot).toEqual(fixture.snapshot);
    });

    it.each(['completed', 'error', 'aborted'] as const)(
      'does not resurrect %s control state',
      async (status) => {
        const path = project();
        const fixture = await openRoot(path);
        const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
          projectPath: path,
          parentSessionId: 'parent',
          operation: fixture.operation,
          snapshot: { ...fixture.snapshot, status },
        });
        await expect(
          fixture.host.ports.readNativeChapterCheckpoint!({
            projectPath: path,
            parentSessionId: 'parent',
            expectedRunId: exact.runId,
          }),
        ).rejects.toThrow('terminal');
        await expect(
          fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
        ).rejects.toThrow('native-chapter-checkpoint-terminal');
        expect(fixture.dispatches()).toBe(1);
      },
    );

    it('detects changed full snapshot and original binding rather than accepting display facts', async () => {
      const path = project();
      const fixture = await openRoot(path);
      const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: fixture.snapshot,
      });
      const db = database(path);
      try {
        db.prepare(
          "UPDATE closure_pi_chapter_checkpoints SET snapshot_json=json_set(snapshot_json,'$.artifacts.chapter_brief_input.brief.goal','foreign goal')",
        ).run();
        await expect(
          fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
        ).rejects.toThrow('snapshot-hash-mismatch');
        db.prepare('UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?').run(
          JSON.stringify(fixture.snapshot),
        );
        db.prepare(
          "UPDATE closure_pi_bindings SET binding_json=json_set(binding_json,'$.fixtureSourceDrift',1)",
        ).run();
        await expect(
          fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
        ).rejects.toThrow('original-changed');
      } finally {
        db.close();
      }
      expect(fixture.dispatches()).toBe(1);
    });

    it('keeps original CLI deadline/unknown hold and never refreshes it at cold consumption', async () => {
      const path = project();
      let clock = Date.now();
      const fixture = await openRoot(path, () => clock, true);
      const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: fixture.snapshot,
      });
      const db = database(path);
      try {
        const original = db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all();
        expect(original).toHaveLength(1);
        expect(original[0]).toMatchObject({ status: 'unknown' });
        const row = db.prepare('SELECT deadline_ms FROM closure_pi_chapter_checkpoints').get() as {
          deadline_ms: number;
        };
        clock = row.deadline_ms;
        const claim = await fixture.host.ports.consumeNativeChapterCheckpoint!({
          checkpoint: exact,
        });
        expect(claim.abort.aborted).toBe(false);
        expect(db.prepare('SELECT deadline_ms FROM closure_pi_chapter_checkpoints').get()).toEqual(
          row,
        );
        expect(db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all()).toEqual(
          original,
        );
        expect(fixture.dispatches()).toBe(1);
      } finally {
        db.close();
      }
    });

    it('retains original absolute deadline provenance on consumed continuation without wall-clock abort', async () => {
      const path = project();
      let clock = Date.now();
      const fixture = await openRoot(path, () => clock, true);
      const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: fixture.snapshot,
      });
      const db = database(path);
      try {
        const row = db.prepare('SELECT deadline_ms FROM closure_pi_chapter_checkpoints').get() as {
          deadline_ms: number;
        };
        const before = db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all();
        clock = row.deadline_ms - 20;
        const claim = await fixture.host.ports.consumeNativeChapterCheckpoint!({
          checkpoint: exact,
        });
        expect(claim.abort.aborted).toBe(false);
        expect(db.prepare('SELECT deadline_ms FROM closure_pi_chapter_checkpoints').get()).toEqual(
          row,
        );
        expect(db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all()).toEqual(
          before,
        );
        expect(fixture.dispatches()).toBe(1);
      } finally {
        db.close();
      }
    });

    it('refuses unknown native effects without clearing their original receipt or model accounting', async () => {
      const path = project();
      const fixture = await openRoot(path);
      const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: fixture.snapshot,
      });
      await expect(
        fixture.host.ports.runNativeOperationTool!(
          {
            operation: fixture.operation,
            role: 'chain-mutation',
            invocationKey: 'owned-uncertain-read',
            toolId: 'chapter_read',
            params: { chapterId: 'old' },
          },
          async (ctx) => {
            (ctx as typeof ctx & { markEffectStarted: () => void }).markEffectStarted();
            throw new Error('owned effect outcome uncertain');
          },
        ),
      ).rejects.toThrow('owned effect outcome uncertain');
      const db = database(path);
      try {
        const before = db.prepare('SELECT status,result_json FROM closure_pi_occurrences').all();
        expect(before).toContainEqual(expect.objectContaining({ status: 'unknown' }));
        await expect(
          fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
        ).rejects.toThrow('effect-unknown');
        expect(db.prepare('SELECT status,result_json FROM closure_pi_occurrences').all()).toEqual(
          before,
        );
        expect(fixture.dispatches()).toBe(1);
      } finally {
        db.close();
      }
    });

    it('retains exact loop cap/count/revision through native SQLite and author redo; plain runners keep their existing independent count', async () => {
      const path = project();
      const fixture = await openRoot(path);
      let writerCalls = 0,
        routeCalls = 0;
      const chain: ChainNodeDef[] = [
        {
          id: 'writer',
          node: {
            contract: null,
            run: async () => ({
              stateKey: 'draft.initial',
              artifact: { text: `real revision ${++writerCalls}` },
            }),
          },
        },
        {
          id: 'route-agent',
          checkpointStage: 'final',
          node: {
            contract: null,
            run: async () => {
              routeCalls++;
              return {
                stateKey: 'route_decision',
                artifact: { decision: 'auto_revise', reason: 'test the real finite loop' },
              };
            },
          },
        },
      ];
      const nativeChainScope = { parentSessionId: 'parent', executionKey: 'chapter:parent' };
      const loops = [{ from: 'writer', through: 'route-agent', cap: 1 }];
      const initialArtifacts: Record<string, unknown> = structuredClone(fixture.snapshot.artifacts);
      delete initialArtifacts.native_chain_execution;
      const deps = {
        sessionContext: {
          id: 'chain-child',
          projectPath: path,
          agentName: 'chapter-chain',
          status: 'idle' as const,
          messages: [],
          children: [],
          createdAt: 1,
          updatedAt: 1,
        },
        signal: new AbortController().signal,
        generate: async () => {
          throw new Error('pure runner test cannot generate');
        },
      };
      const first = await runChain(
        { chain, loops, initialArtifacts, nativeChainScope, requirement: '' },
        deps,
      );
      expect(first.status).toBe('paused');
      expect(first.revisionCount).toBe(1);
      expect(writerCalls).toBe(2);
      expect(routeCalls).toBe(2);
      const saved = await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: first,
      });
      const loaded = await fixture.host.ports.readNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        expectedRunId: first.runId,
      });
      const snapshot = loaded!.snapshot as typeof first;
      const claim = await fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: saved });
      writerCalls = 0;
      routeCalls = 0;
      const redone = await runChain(
        { chain, loops, initialArtifacts: snapshot.artifacts, nativeChainScope, requirement: '' },
        deps,
      );
      expect(redone.status).toBe('paused');
      expect(redone.revisionCount).toBe(1);
      expect(writerCalls).toBe(1);
      expect(routeCalls).toBe(1);
      await fixture.host.ports.persistNativeChapterCheckpoint!({
        projectPath: path,
        parentSessionId: 'parent',
        operation: fixture.operation,
        snapshot: redone,
        claim,
      });
      writerCalls = 0;
      routeCalls = 0;
      await runChain({ chain, loops, initialArtifacts: snapshot.artifacts, requirement: '' }, deps);
      expect(writerCalls).toBe(2);
      expect(routeCalls).toBe(2);
      for (const kind of ['missing', 'changed-cap'] as const) {
        writerCalls = 0;
        routeCalls = 0;
        const artifacts = structuredClone(snapshot.artifacts);
        if (kind === 'missing')
          delete (artifacts.native_chain_execution as { loops?: unknown }).loops;
        await expect(
          runChain(
            {
              chain,
              loops: kind === 'changed-cap' ? [{ ...loops[0], cap: 2 }] : loops,
              initialArtifacts: artifacts,
              nativeChainScope,
              requirement: '',
            },
            deps,
          ),
        ).rejects.toThrow('loop-checkpoint-conflict');
        expect(writerCalls).toBe(0);
        expect(routeCalls).toBe(0);
      }
      expect(fixture.dispatches()).toBe(1);
    });

    it.each(['actor', 'project', 'permissions'] as const)(
      'rechecks original current %s authority at consumption',
      async (field) => {
        const path = project();
        const fixture = await openRoot(path);
        const exact = await fixture.host.ports.persistNativeChapterCheckpoint!({
          projectPath: path,
          parentSessionId: 'parent',
          operation: fixture.operation,
          snapshot: fixture.snapshot,
        });
        const db = database(path);
        try {
          const attempts = db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all();
          if (field === 'actor')
            db.prepare(
              "UPDATE closure_pi_authority SET actor='foreign-actor' WHERE scope='conversation'",
            ).run();
          else if (field === 'project')
            db.prepare(
              "UPDATE closure_pi_authority SET project_path=? WHERE scope='conversation'",
            ).run(`${path}-foreign`);
          else
            db.prepare(
              "UPDATE closure_pi_authority SET permissions_json='[]' WHERE scope='conversation'",
            ).run();
          await expect(
            fixture.host.ports.consumeNativeChapterCheckpoint!({ checkpoint: exact }),
          ).rejects.toThrow();
          expect(db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all()).toEqual(
            attempts,
          );
          expect(fixture.dispatches()).toBe(1);
        } finally {
          db.close();
        }
      },
    );

    it('cancels the exact cold paused operation without consuming it or altering its old attempts', async () => {
      const path = project();
      const fixture = await openDurableNativeWorkflow(path, response);
      closers.push(fixture.close);
      const parent = fixture.runtime.createSession({
        agentName: 'creative-director',
        projectPath: path,
      });
      const artifacts = {
        scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
        chapter_brief_input: { episodeId: 'ep1', brief: { goal: 'Cancel exact native pause' } },
        settings_context: 'Frozen',
        promise_registry: { promises: [], beats: [], version: 0 },
      };
      await fixture.prepare(parent.id, artifacts);
      const paused = await fixture.runtime.runChapterChain(parent.id, artifacts, {
        mode: { pauseStages: ['brief'], escalateMode: 'ask' },
      });
      expect(paused.status).toBe('paused');
      const db = database(path);
      try {
        const attempts = db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all();
        await fixture.runtime.cancelChapterOperation(parent.id, path, paused.runId);
        const saved = db
          .prepare(
            'SELECT version.snapshot_json FROM closure_pi_chapter_current AS current JOIN closure_pi_chapter_checkpoints AS version USING (project_path,parent_session_id,run_id,revision) WHERE current.parent_session_id=? AND current.run_id=?',
          )
          .get(parent.id, paused.runId) as { snapshot_json: string };
        expect(JSON.parse(saved.snapshot_json)).toMatchObject({ status: 'aborted' });
        expect(db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all()).toEqual(
          attempts,
        );
        await expect(
          fixture.runtime.claimChapterSnapshotForResume(parent.id, path, paused.runId),
        ).rejects.toThrow();
      } finally {
        db.close();
      }
    });

    it('upgrades a genuine v13 shape additively without manufacturing a checkpoint for an older displayed pause', async () => {
      const path = project();
      const first = await openRoot(path);
      await first.host.close();
      closers.pop();
      const db = database(path);
      let attempts: unknown;
      try {
        attempts = db.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all();
        db.exec(
          'DROP TABLE closure_pi_chapter_current; DROP TABLE closure_pi_chapter_checkpoints; DROP TABLE closure_pi_workbench_checkpoints; DROP TABLE closure_pi_workbench_history; DROP TABLE closure_pi_workbench_drafts; DROP TABLE closure_pi_native_owner_binding; ALTER TABLE closure_pi_authority DROP COLUMN workbench_json; ALTER TABLE closure_pi_authority DROP COLUMN owner_scope_json; UPDATE closure_pi_host_schema SET version=13',
        );
      } finally {
        db.close();
      }
      const next = await openRoot(path);
      expect(next.dispatches()).toBe(0);
      await expect(
        next.host.ports.readNativeChapterCheckpoint!({
          projectPath: path,
          parentSessionId: 'parent',
          expectedRunId: 'old-display-only-run',
        }),
      ).resolves.toBeUndefined();
      const migrated = database(path);
      try {
        expect(migrated.prepare('SELECT version FROM closure_pi_host_schema').get()).toEqual({
          version: CLOSURE_PI_HOST_SCHEMA_VERSION,
        });
        expect(
          migrated.prepare('SELECT status,outcome_json FROM closure_pi_attempts').all(),
        ).toEqual(attempts);
        expect(
          migrated.prepare('SELECT count(*) AS n FROM closure_pi_chapter_checkpoints').get(),
        ).toEqual({ n: 0 });
      } finally {
        migrated.close();
      }
    });
  });
});

describe('nativeChapterResumableCloseout', () => {
  function makeTx(raw: Database.Database): BetterSqliteTransactionContext {
    return {
      execSync: (sql) => raw.exec(sql),
      runSync: (sql, ...params) => raw.prepare(sql).run(...params),
      getSync: <T extends object>(sql: string, ...params: unknown[]) =>
        raw.prepare(sql).get(...params) as T | undefined,
      allSync: <T extends object>(sql: string, ...params: unknown[]) =>
        raw.prepare(sql).all(...params) as T[],
      exec: async (sql) => {
        raw.exec(sql);
      },
      run: async (sql, ...params) => {
        raw.prepare(sql).run(...params);
      },
      runCounted: async (sql, ...params) => raw.prepare(sql).run(...params).changes,
      get: async <T extends object>(sql: string, ...params: unknown[]) =>
        raw.prepare(sql).get(...params) as T | undefined,
      all: async <T extends object>(sql: string, ...params: unknown[]) =>
        raw.prepare(sql).all(...params) as T[],
    };
  }

  function setupStore() {
    const raw = new Database(':memory:');
    raw.exec(`
      CREATE TABLE closure_pi_chapter_checkpoints (
        project_path TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        snapshot_hash TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        operation_json TEXT NOT NULL,
        binding_hash TEXT NOT NULL,
        actor TEXT NOT NULL,
        deadline_ms INTEGER,
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (project_path, parent_session_id, run_id, revision)
      );
      CREATE TABLE closure_pi_chapter_current (
        project_path TEXT NOT NULL,
        parent_session_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        snapshot_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        claim_id TEXT,
        PRIMARY KEY (project_path, parent_session_id)
      );
    `);
    const tx = makeTx(raw);
    const projectPath = 'C:/Workspace/Demo/synthetic-project';
    const parentSessionId = 'sess-parent-1';
    const operation: PiNativeOperationRef = {
      projectPath,
      sessionId: parentSessionId,
      originalRequestId: 'req-1',
    };
    const store = createNativeChapterCheckpointStore({
      projectPath,
      now: () => 1700000000000,
      qualify: (_tx, _op, _cancelling, parent) => ({
        bindingHash: 'bind-1',
        actor: 'user',
        invocationKey: `chapter:${parent}`,
        cancelled: false,
      }),
    });
    return { raw, tx, projectPath, parentSessionId, operation, store };
  }

  function makeSnapshot(
    projectPath: string,
    parentSessionId: string,
    operation: PiNativeOperationRef,
    overrides: Record<string, unknown> = {},
  ) {
    return {
      runId: 'run-1',
      projectPath,
      status: 'running',
      currentNodeId: 'draft-writer-agent',
      completedNodes: ['brief-compiler-node', 'brief-reviewer-node', 'revision-optimizer-node'],
      pendingNodes: ['draft-writer-agent'],
      completedNodeCount: 3,
      review: null,
      archive: null,
      delivery: null,
      feedback: null,
      artifacts: {
        native_chapter_operation: {
          source: 'chapter-chain',
          attempt: 1,
          local: true,
          operation,
          invocationKey: `chapter:${parentSessionId}`,
        },
        native_chain_execution: {
          version: 1,
          projectPath,
          parentSessionId,
          executionKey: `chapter:${parentSessionId}`,
          nodes: {
            'brief-compiler-node': { attempt: 1, completed: true },
            'brief-reviewer-node': { attempt: 1, completed: true },
            'revision-optimizer-node': { attempt: 1, completed: true },
            'draft-writer-agent': { attempt: 1, completed: false },
          },
          loops: {},
        },
      },
      ...overrides,
    };
  }

  describe('nativeChapterCheckpoint resumable error closeout', () => {
    it('allows same-run resumable error closeout after step-persist without throwing active-run-conflict', () => {
      const { raw, tx, projectPath, parentSessionId, operation, store } = setupStore();
      try {
        const runningRef = store.persist(tx, {
          projectPath,
          parentSessionId,
          operation,
          snapshot: makeSnapshot(projectPath, parentSessionId, operation, {
            status: 'running',
            currentNodeId: 'draft-writer-agent',
          }),
        });
        const stepErrorRef = store.persist(tx, {
          projectPath,
          parentSessionId,
          operation,
          previous: runningRef,
          snapshot: makeSnapshot(projectPath, parentSessionId, operation, {
            status: 'error',
            resumable: true,
            failedNodeId: 'draft-writer-agent',
            currentNodeId: 'draft-writer-agent',
          }),
        });
        const finalErrorRef = store.persist(tx, {
          projectPath,
          parentSessionId,
          operation,
          previous: stepErrorRef,
          snapshot: makeSnapshot(projectPath, parentSessionId, operation, {
            status: 'error',
            resumable: true,
            failedNodeId: 'draft-writer-agent',
            currentNodeId: null,
          }),
        });
        expect(finalErrorRef.revision).toBe(3);
        const recovered = store.read(tx, { projectPath, parentSessionId });
        const recoveredSnap = recovered?.snapshot as Record<string, unknown> | undefined;
        expect(recoveredSnap?.status).toBe('error');
        expect(recoveredSnap?.resumable).toBe(true);
        expect(recoveredSnap?.failedNodeId).toBe('draft-writer-agent');
      } finally {
        raw.close();
      }
    });

    it('still refuses active-run-conflict when overwriting a genuine human-paused checkpoint without consumption', () => {
      const { raw, tx, projectPath, parentSessionId, operation, store } = setupStore();
      try {
        const pausedRef = store.persist(tx, {
          projectPath,
          parentSessionId,
          operation,
          snapshot: makeSnapshot(projectPath, parentSessionId, operation, {
            status: 'paused',
            currentNodeId: 'brief-compiler-node',
          }),
        });
        expect(() =>
          store.persist(tx, {
            projectPath,
            parentSessionId,
            operation,
            previous: pausedRef,
            snapshot: makeSnapshot(projectPath, parentSessionId, operation, {
              status: 'error',
              resumable: true,
              failedNodeId: 'draft-writer-agent',
              currentNodeId: null,
            }),
          }),
        ).toThrow('native-chapter-checkpoint-active-run-conflict');
      } finally {
        raw.close();
      }
    });
  });
});

describe('nativeChapterSourceReceipt', () => {
  const operation = {
    projectPath: '/private/project',
    sessionId: 'original',
    originalRequestId: 'original#1',
  };
  const mutation = {
    version: 1 as const,
    targets: [
      {
        kind: 'creative-field' as const,
        field: 'promise_registry',
        before: { fieldVersion: 1, valueSha256: 'a'.repeat(64), locked: false, present: true },
        after: { fieldVersion: 2, valueSha256: 'b'.repeat(64), locked: false, present: true },
      },
    ],
  };
  const receipt: NativeChapterSourceReceipt = {
    kind: 'native-chapter-source-mutation',
    version: 1,
    operation,
    occurrenceKey: 'exact-key',
    toolId: 'promise_ledger_update',
    paramsHash: canonicalJsonHash({ autoApply: true }),
    manifestRevision: 'frozen-manifest',
    mutation,
  };
  const row = (): NativeChapterSourceOccurrenceRow => ({
    occurrence_key: receipt.occurrenceKey,
    tool_id: receipt.toolId,
    origin: 'native.operation',
    session_id: 'exact-leaf',
    params_hash: receipt.paramsHash,
    manifest_revision: receipt.manifestRevision,
    status: 'confirmed',
    authority_json: JSON.stringify({ actor: 'host', projectPath: operation.projectPath }),
    evidence_json: JSON.stringify(receipt),
    result_json: JSON.stringify({
      output: 'saved',
      metadata: { nativeChapterSourceMutation: mutation },
    }),
  });
  function read(rows: readonly NativeChapterSourceOccurrenceRow[], qualifyOccurrence = () => true) {
    const tx = { allSync: () => rows } as unknown as BetterSqliteTransactionContext;
    return readNativeChapterSourceReceiptsInTx(tx, {
      operation,
      actor: 'host',
      projectPath: operation.projectPath,
      sessionIds: ['exact-leaf'],
      qualifyOccurrence,
    });
  }

  describe('exact native chapter source receipt reader', () => {
    it('returns the exact confirmed transition and retains distinct absence/value/version/lock observations', () => {
      expect(read([row()])).toEqual([receipt]);
      const absent = observeNativeChapterCreativeSource({}, 'promise_registry');
      const explicitNull = observeNativeChapterCreativeSource(
        { promise_registry: null },
        'promise_registry',
      );
      expect(absent.present).toBe(false);
      expect(explicitNull.present).toBe(true);
      expect(absent.valueSha256).toBe(explicitNull.valueSha256);
      expect(
        observeNativeChapterCreativeSource(
          {
            promise_registry: {},
            field_metadata: { promise_registry: { version: 7, locked: true } },
          },
          'promise_registry',
        ),
      ).toMatchObject({ fieldVersion: 7, locked: true, present: true });
    });

    it.each(['prepared', 'dispatching', 'unknown'])(
      'refuses %s original effects instead of recapturing current source',
      (status) => {
        expect(() => read([{ ...row(), status }])).toThrow(
          'native-chapter-source-occurrence-unsettled',
        );
      },
    );

    it.each([
      { authority_json: null },
      { authority_json: '{broken' },
      {
        authority_json: JSON.stringify({ actor: 'different', projectPath: operation.projectPath }),
      },
      { authority_json: JSON.stringify({ actor: 'host', projectPath: '/foreign' }) },
    ])('refuses missing/damaged/foreign authority %j', (changes) => {
      expect(() => read([{ ...row(), ...changes }])).toThrow(
        'native-chapter-source-occurrence-authority-damaged',
      );
    });

    it.each([
      { evidence_json: null },
      { evidence_json: '{broken' },
      {
        evidence_json: JSON.stringify({
          ...receipt,
          mutation: { version: 1, targets: [mutation.targets[0], mutation.targets[0]] },
        }),
      },
    ])('refuses absent/damaged/ambiguous receipt %j', (changes) => {
      expect(() => read([{ ...row(), ...changes }])).toThrow(
        'native-chapter-source-receipt-missing-or-damaged',
      );
    });

    it.each(['occurrenceKey', 'toolId', 'paramsHash', 'manifestRevision', 'operation'] as const)(
      'cannot borrow a confirmed receipt with changed %s',
      (key) => {
        const changed = {
          ...receipt,
          [key]:
            key === 'operation'
              ? { ...operation, originalRequestId: 'new#1' }
              : key === 'paramsHash'
                ? 'f'.repeat(64)
                : key === 'toolId'
                  ? 'arc_ledger_update'
                  : 'foreign',
        };
        expect(() => read([{ ...row(), evidence_json: JSON.stringify(changed) }])).toThrow(
          'native-chapter-source-receipt-binding-mismatch',
        );
      },
    );

    it('requires the same complete persisted result projection, never a boolean effect marker', () => {
      expect(() =>
        read([
          {
            ...row(),
            result_json: JSON.stringify({ metadata: { applied: true, source: 'agent' } }),
          },
        ]),
      ).toThrow('native-chapter-source-receipt-result-mismatch');
      expect(() =>
        read([
          {
            ...row(),
            result_json: JSON.stringify({
              metadata: { nativeChapterSourceMutation: { version: 1, targets: [] } },
            }),
          },
        ]),
      ).toThrow('native-chapter-source-receipt-result-mismatch');
    });

    it('skips positively foreign original operations and known no-effect rows without granting their current bytes', () => {
      expect(read([{ ...row(), status: 'unknown' }], () => false)).toEqual([]);
      expect(
        read([{ ...row(), status: 'failed-no-effect', evidence_json: null, result_json: null }]),
      ).toEqual([]);
    });

    it('refuses exhausted receipt windows without selecting a latest or prefix result', () => {
      expect(() => read(Array.from({ length: 4097 }, row))).toThrow(
        'native-chapter-source-receipt-window-exhausted',
      );
    });

    it('qualifies the actual delivered read and refuses descriptor/output substitution', () => {
      const output = 'actual consumed chapter';
      const descriptor = {
        version: 1,
        chapterId: 'prior',
        relativePath: 'chapters/prior.md',
        sha256: 'c'.repeat(64),
      };
      const evidence = {
        kind: 'native-chapter-source-read',
        version: 1,
        operation,
        occurrenceKey: 'read-key',
        toolId: 'chapter_read',
        paramsHash: 'd'.repeat(64),
        manifestRevision: 'read-manifest',
        read: descriptor,
        delivered: {
          sha256: createHash('sha256').update(output).digest('hex'),
          bytes: Buffer.byteLength(output),
        },
      };
      const readRow = {
        ...row(),
        occurrence_key: 'read-key',
        tool_id: 'chapter_read',
        params_hash: 'd'.repeat(64),
        manifest_revision: 'read-manifest',
        evidence_json: JSON.stringify(evidence),
        result_json: JSON.stringify({ output, metadata: { nativeChapterSourceRead: descriptor } }),
      };
      expect(read([readRow])).toEqual([evidence]);
      expect(() =>
        read([
          {
            ...readRow,
            result_json: JSON.stringify({
              output: 'substituted',
              metadata: { nativeChapterSourceRead: descriptor },
            }),
          },
        ]),
      ).toThrow('native-chapter-source-read-result-mismatch');
      expect(() => read([{ ...readRow, status: 'unknown' }])).toThrow(
        'native-chapter-source-occurrence-unsettled',
      );
    });
  });
});
