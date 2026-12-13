import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { evictSession } from '../../../../agent/src/agent/session';
import {
  messagesForScript,
  openDurableNativeWorkflow,
} from '../durableGatewayNativeWorkflowFixture';
import type { GenerationMessage } from '@closure/shared-contracts';
import { rmBestEffort } from './piDurableFixture';
import { captureNativeOperation } from '../../main/runtime/piDurable/nativeOperation';
import { readNativeChapterProjectDocument } from '../../main/runtime/nativeChapterSourceReceipt';
import { allowPath, revokePath } from '../../main/ipc/pathGuard';
import * as writerNode from '../../../../agent/src/nodes/writer-node';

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
        // The first normal draft archive fails, then the author cancels before
        // the next node. The same draft has never been marked archived.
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
      // Keep the real durable commit/qualification. Delay only delivery of its
      // first terminal receipt beyond the runner's finite metadata wait.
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
      // All pending work after the observed port receipt is promise continuation;
      // drain that turn, rather than sleeping or inferring absence from a timeout.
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
            // A plain read has no forward closeout capture, even in this host.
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
      const parent = f.runtime.createSession({ agentName: 'creative-director', projectPath: path });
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
          db.prepare('UPDATE closure_pi_chapter_checkpoints SET binding_hash=? WHERE run_id=?').run(
            '0'.repeat(64),
            row.run_id,
          );
          await expect(active.host.ports.readNativeChapterCheckpoint!(read)).rejects.toThrow(
            'original-changed',
          );
          expect(
            db
              .prepare('SELECT status FROM closure_pi_chapter_current WHERE parent_session_id=?')
              .get(parent.id),
          ).toEqual({ status: 'running' });
          db.prepare('UPDATE closure_pi_chapter_checkpoints SET binding_hash=? WHERE run_id=?').run(
            version.binding_hash,
            row.run_id,
          );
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
        // Both modes now take a distinct explicit author action, never a replay.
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
    // The durable writer is deliberately held, so no terminal chain result may escape it.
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
