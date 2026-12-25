import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type {
  CliProviderAdapter,
  ModelRef,
  PiNativeOperationRef,
  PiNativeOperationRoleConfig,
  PiNativeTurnEvent,
} from '@closure/shared-contracts';
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'https://explicit-abort.invalid',
      apiKey: 'synthetic-only',
    }),
    handleGenerateText: () => {
      throw new Error('unowned transport forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('unowned transport forbidden');
    },
  })),
);
import { createEmptyProjectDocument } from '../../main/sync';
import { createWorkflowRuntime, RunStateStore, setTaskSlotResolver } from '@closure/desktop-agent';
import { closeDb } from '../../../../agent/src/agent/persistence';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { registerCliProviderAdapter } from '@closure/pi-runtime-host/runtime/cliBridge/providerRegistry';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { rmBestEffort } from './piDurableFixture';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';

const mainRef = { keyId: 'explicit-abort-main', modelId: 'main' };
const directorRef = { keyId: 'explicit-abort-director', modelId: 'director' };
const planRef = { keyId: 'explicit-abort-plan', modelId: 'plan' };
const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  _setModelConfigDirForTest(null);
  setTaskSlotResolver(undefined);
});

async function fixture() {
  const projectPath = mkdtempSync(join(tmpdir(), 'native-explicit-abort-'));
  allowPath(projectPath);
  _setModelConfigDirForTest(join(projectPath, 'isolated-model-config'));
  writeFileSync(
    join(projectPath, 'project.yaml'),
    JSON.stringify(createEmptyProjectDocument('Finite explicit abort')),
  );
  let clock = Date.now();
  let physicalCalls = 0;
  const capabilities: CliProviderAdapter['capabilities'] = {
    text: true,
    closureTools: true,
    streaming: true,
    structuredOutput: true,
    vision: false,
    toolIsolation: 'verified',
    dynamicTools: 'live',
    roundLimit: 'provider',
    usage: 'turn',
    exactResume: false,
    thinkingLevels: ['off'],
  };
  const executable = join(projectPath, 'controlled-entry.exe');
  writeFileSync(executable, 'Finite fixture executable identity; never executed');
  const adapter: CliProviderAdapter = {
    protocol: 'claude-code-cli',
    capabilities,
    discover: async () => ({
      protocol: 'claude-code-cli',
      status: 'ready',
      checkedAt: clock,
      models: [],
    }),
    resolveExecutable: async () => executable,
    qualifyTurn: async () => ({
      ...capabilities,
      executableVersion: 'controlled-prepared-v1',
      executableArtifacts: [executable],
    }),
    prepareTurn: async (selected, signal) => {
      if (!signal) throw new Error('controlled native signal required');
      signal.throwIfAborted();
      let used = false,
        closed = false;
      return {
        qualification: await adapter.qualifyTurn!(selected, signal),
        assertCurrent: async (current) => {
          current.throwIfAborted();
          if (closed) throw new Error('controlled lease closed');
        },
        close: async () => {
          closed = true;
        },
        run: async (input, callbacks) => {
          if (used || closed || input.modelId !== selected.modelId)
            throw new Error('controlled lease target or reuse mismatch');
          used = true;
          physicalCalls++;
          input.signal.throwIfAborted();
          callbacks.onVisibleRound('bounded-fixture-response');
          const text = JSON.stringify(
            input.keyId === directorRef.keyId
              ? { infoRelease: [], emotion: { points: [] }, atomicEdits: null }
              : { verdict: 'pass', summary: 'Finite planning review', findings: [] },
          );
          const usage = { promptTokens: 4, completionTokens: 6, totalTokens: 10 };
          callbacks.onUsage(usage, 'bounded-fixture-response');
          return { text, usage, usageComplete: false };
        },
      };
    },
    runTurn: async () => {
      throw new Error('production prepared path required');
    },
    cancel: async () => undefined,
  };
  const unregister = registerCliProviderAdapter(adapter);
  setTaskSlotResolver((slot) => (slot === 'dispatch' ? directorRef : planRef));
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      physicalCalls++;
      if (call.payload.ref.keyId !== mainRef.keyId)
        throw new Error('child bypassed its native CLI fixture');
      return call.payload.request.messages.at(-1)?.role === 'tool'
        ? {
            model: mainRef.modelId,
            text: 'The requested chapter operation returned.',
            finishReason: 'stop',
            usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
          }
        : {
            model: mainRef.modelId,
            text: '',
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'exact-write-chapter',
                name: 'write_chapter',
                arguments: '{"episodeId":"ep1"}',
              },
            ],
            usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
          };
    },
  });
  for (const ref of [mainRef, directorRef, planRef])
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'bounded-explicit-abort-fixture',
      contextWindow: 65_536,
      maxOutputTokens: 2048,
    });
  // The host's injected clock is the production deadline seam. No real wait or
  // source-budget rewrite is used to expire the original CLI operation.
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    now: () => clock,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    qualifyExternalTurn: () => undefined,
    resolveExternalTurnMode: () => 'closure-tools',
    resolveExternalModel: (ref) => ({
      ...ref,
      protocol: ref.keyId === mainRef.keyId ? 'openai-compatible' : 'claude-code-cli',
      cliExecutable: executable,
      baseUrl: 'https://explicit-abort.invalid',
      apiKey: 'synthetic-only',
      capability: 'text',
    }),
  });
  const runtime = createWorkflowRuntime({
    runState: new RunStateStore(),
    generate: async () => {
      throw new Error('second executor forbidden');
    },
    nativeDialogue: {
      ...host.ports,
      createNativeChapterSourceValidator: (input) =>
        createNativeChapterSourceValidator({
          ...input,
          readOriginalSourceRevisions: (request) =>
            host.ports.readNativeOperationSourceRevisions!(request),
          readReceipts: (request) => host.ports.readNativeOperationSourceReceipts!(request),
        }),
    },
  });
  const parent = runtime.createSession({ projectPath, agentName: 'creative-director' });
  cleanup.push(async () => {
    await host.close();
    unregister();
    revokePath(projectPath);
    closeDb(projectPath);
    rmBestEffort(projectPath);
  });
  let db: Database.Database | undefined;
  const database = () =>
    (db ??= new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite')));
  cleanup.push(async () => {
    db?.close();
  });
  const attempts = () =>
    database().prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all();
  const current = () =>
    database()
      .prepare('SELECT * FROM closure_pi_chapter_current WHERE parent_session_id=?')
      .get(parent.id) as {
      run_id: string;
      revision: number;
      snapshot_hash: string;
      status: string;
      claim_id: string | null;
    };
  const version = () =>
    database()
      .prepare(
        'SELECT * FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? AND revision=?',
      )
      .get(parent.id, current().run_id, current().revision) as {
      snapshot_json: string;
      operation_json: string;
      deadline_ms: number;
      revision: number;
    };
  const invoke = async (
    requestId: string,
    changeAuthor?: (author: {
      originalRequestId: string;
      params: { episodeId: string };
      toolOccurrence: {
        kind: 'live-tool';
        sourceMessageId: string;
        callId: string;
        callIndex: number;
        toolName: string;
      };
    }) => void,
  ) => {
    const candidates = runtime.captureChapterRoleToolCandidates('suggest');
    const roles: Record<string, PiNativeOperationRoleConfig> = {};
    for (const slot of [
      'dispatch',
      'plan-review',
      'writer-draft',
      'writer-selfcheck',
      'review-judge',
      'multi-review',
      'revision-guard',
      'route-judge',
      'extraction',
    ] as const)
      roles[slot] = {
        slot,
        toolCandidates: candidates[slot] ?? [],
        permissionMode: 'suggest',
        maxRounds: 30,
      };
    roles.director = {
      slot: 'dispatch',
      toolCandidates: candidates.director,
      permissionMode: 'suggest',
      maxRounds: 30,
    };
    const events: PiNativeTurnEvent[] = [];
    let summary: Awaited<ReturnType<typeof runtime.runChapterChain>> | undefined;
    const result = await host.ports.runNativeTurn(
      {
        projectPath,
        sessionId: parent.id,
        requestId,
        modelRef: mainRef,
        operationCapture: captureNativeOperation(
          { projectPath, roles, runPlan: { planId: 'finite-author-policy' } },
          () => ({ ceilingTokens: 1_000_000 }),
        ),
        userContent: requestId,
        permissionMode: 'suggest',
        maxRounds: 3,
        abort: new AbortController().signal,
        onEvent: (event) => events.push(event),
        tools: [
          {
            id: 'write_chapter',
            description: 'Exact chapter request',
            parametersJson: {
              type: 'object',
              properties: { episodeId: { type: 'string' } },
              required: ['episodeId'],
            },
          },
        ],
      },
      async (call) => {
        const author = {
          originalRequestId: requestId,
          params: { episodeId: 'ep1' },
          toolOccurrence: {
            kind: 'live-tool' as const,
            sourceMessageId: call.sourceMessageId!,
            callId: call.callId,
            callIndex: call.callIndex!,
            toolName: call.toolName,
          },
        };
        changeAuthor?.(author);
        expect(
          await runtime.prepareChapterContinuation(parent.id, author.params, {
            sessionId: parent.id,
            ...author,
          }),
        ).toBeUndefined();
        summary = await runtime.runChapterChain(
          parent.id,
          {
            scene_graph: { nodes: [{ id: 's1', episodeId: 'ep1' }] },
            chapter_brief_input: {
              episodeId: 'ep1',
              brief: { goal: 'A genuinely new finite author operation' },
            },
            settings_context: 'Owned synthetic settings',
            promise_registry: { promises: [], beats: [], version: 0 },
          },
          {
            mode: { pauseStages: ['brief'], escalateMode: 'ask' },
            nativeOperation: {
              original: { sessionId: parent.id, ...author },
              basis: {
                version: 1,
                project: readNativeChapterProjectDocument(projectPath),
                style: { state: 'absent' },
                world: { state: 'absent' },
                priorChapters: [],
              },
            },
          },
        );
        return { output: 'The chapter paused normally.' };
      },
    );
    return { result, summary, events };
  };
  return {
    projectPath,
    host,
    runtime,
    parent,
    get db() {
      return database();
    },
    attempts,
    current,
    version,
    invoke,
    physicalCalls: () => physicalCalls,
    expire: () => {
      const deadline = version().deadline_ms;
      expect(Number.isFinite(deadline)).toBe(true);
      clock = deadline + 1;
    },
  };
}

describe('explicit paused chapter abort followed by a new author', () => {
  it.each(['unchanged-source', 'new-project-facts'] as const)(
    'admits a distinct new operation after expired explicit abort with a completed original producer, preserving full holds and history (%s)',
    async (source) => {
      const f = await fixture();
      const first = await f.invoke('author:original');
      expect(first.result.status, JSON.stringify(first)).toBe('completed');
      expect(first.summary, JSON.stringify(first.events)).toMatchObject({ status: 'paused' });
      const old = f.current();
      const originalVersion = f.version();
      const operation = JSON.parse(originalVersion.operation_json) as PiNativeOperationRef;
      const ledger = f.attempts();
      expect(
        ledger.some(
          (row) =>
            (row as { status: string }).status === 'unknown' &&
            JSON.parse((row as { outcome_json: string }).outcome_json).runBudget.reservedTokens ===
              65_536,
        ),
      ).toBe(true);
      f.expire();
      const read = {
        projectPath: f.projectPath,
        parentSessionId: f.parent.id,
        expectedRunId: old.run_id,
      };
      // 1f06a0fa removed automatic deadline expiry on paused checkpoints; explicit abort still seals the checkpoint to terminal.
      expect(await f.host.ports.readNativeChapterCheckpoint!(read)).toMatchObject({
        snapshot: { status: 'paused' },
      });
      const beforeAbort = f.physicalCalls();
      await f.runtime.cancelChapterOperation(f.parent.id, f.projectPath, old.run_id);
      f.runtime.clearChainSnapshot(f.parent.id);
      expect(f.current()).toMatchObject({
        run_id: old.run_id,
        revision: old.revision + 1,
        status: 'terminal',
        claim_id: null,
      });
      expect(JSON.parse(f.version().snapshot_json)).toEqual({
        ...JSON.parse(originalVersion.snapshot_json),
        status: 'aborted',
      });
      expect(f.attempts()).toEqual(ledger);
      expect(f.physicalCalls()).toBe(beforeAbort);
      await expect(f.host.ports.readNativeChapterCheckpoint!(read)).rejects.toThrow('terminal');
      await expect(
        f.runtime.loadChainSnapshotForResume(f.parent.id, f.projectPath, old.run_id),
      ).rejects.toThrow('terminal');
      await expect(
        f.runtime.claimChapterSnapshotForResume(f.parent.id, f.projectPath, old.run_id),
      ).rejects.toThrow('terminal');
      await expect(
        f.host.ports.consumeNativeChapterCheckpoint!({
          checkpoint: {
            projectPath: f.projectPath,
            parentSessionId: f.parent.id,
            runId: old.run_id,
            revision: f.current().revision,
            snapshotHash: f.current().snapshot_hash,
          },
        }),
      ).rejects.toThrow('terminal');
      const oldVersions = f.db
        .prepare('SELECT * FROM closure_pi_chapter_checkpoints WHERE run_id=? ORDER BY revision')
        .all(old.run_id);
      if (source === 'new-project-facts') {
        // Synthetic equivalent of authoring ordinary character/local-rule forms
        // after abort. Only the new source captures this changed project basis.
        const project = JSON.parse(readFileSync(join(f.projectPath, 'project.yaml'), 'utf8'));
        project.asset_cards = [
          {
            id: 'traveler',
            type: 'character',
            name: 'Anonymous traveler',
            summary: 'An ordinary traveler who retains the ticket half.',
          },
          {
            id: 'clerk',
            type: 'character',
            name: 'Duty clerk',
            summary: 'An ordinary clerk authorized to log and bag the ticket.',
          },
        ];
        project.world_setting = {
          premise:
            'The counter logs sequential serials and times; matching torn halves retain the same serial. The duty clerk records ordinary bag custody.',
        };
        writeFileSync(join(f.projectPath, 'project.yaml'), JSON.stringify(project));
      }
      const fresh = await f.invoke('author:separately-admitted-new');
      expect(fresh.result.status, JSON.stringify(fresh)).toBe('completed');
      expect(fresh.summary, JSON.stringify(fresh.events)).toMatchObject({ status: 'paused' });
      expect(f.current().run_id).not.toBe(old.run_id);
      expect(JSON.parse(f.version().operation_json)).not.toEqual(operation);
      expect(
        f.db
          .prepare('SELECT * FROM closure_pi_chapter_checkpoints WHERE run_id=? ORDER BY revision')
          .all(old.run_id),
      ).toEqual(oldVersions);
      expect(f.attempts().slice(0, ledger.length)).toEqual(ledger);
      const oldBudgets = new Set(
        ledger
          .map(
            (row) =>
              JSON.parse((row as { outcome_json: string }).outcome_json).runBudget?.budgetRef,
          )
          .filter(Boolean),
      );
      const freshBudgets = f
        .attempts()
        .slice(ledger.length)
        .map(
          (row) => JSON.parse((row as { outcome_json: string }).outcome_json).runBudget?.budgetRef,
        )
        .filter(Boolean);
      expect(freshBudgets.length).toBeGreaterThan(0);
      expect(freshBudgets.every((budget) => !oldBudgets.has(budget))).toBe(true);
      const requests = f.db
        .prepare(
          'SELECT request_id FROM closure_pi_bindings WHERE request_id IN (?,?) ORDER BY request_id',
        )
        .all('author:original', 'author:separately-admitted-new');
      expect(requests).toHaveLength(2);
    },
  );

  const invalid = [
    'missing-predecessor',
    'corrupt-predecessor',
    'predecessor-hash',
    'not-paused-predecessor',
    'changed-closeout',
    'wrong-operation',
    'wrong-revision',
    'unrevoked',
    'wrong-actor',
    'claimed',
    'active',
    'producer-not-terminal',
    'producer-generation-waiting',
    'unsettled-effect',
    'new-request',
    'new-occurrence',
    'new-params',
    'new-revoked',
    'new-capture-missing',
  ] as const;
  it.each(invalid)(
    'refuses unclear historical abort or unqualified new source: %s',
    async (variant) => {
      const f = await fixture();
      const first = await f.invoke('author:original');
      expect(first.summary, JSON.stringify(first.events)).toMatchObject({ status: 'paused' });
      const paused = f.current();
      f.expire();
      await f.runtime.cancelChapterOperation(f.parent.id, f.projectPath, paused.run_id);
      f.runtime.clearChainSnapshot(f.parent.id);
      const aborted = f.current();
      const operation = JSON.parse(f.version().operation_json) as PiNativeOperationRef;
      const map = f.db
        .prepare(
          "SELECT conversation_id FROM closure_pi_session_map WHERE business_id=? AND project_path=? AND map_kind IN ('session','child','oneshot')",
        )
        .get(operation.sessionId, f.projectPath) as { conversation_id: string };
      const changeVersion = (
        revision: number,
        change: (snapshot: Record<string, unknown>) => void,
      ) => {
        const row = f.db
          .prepare(
            'SELECT snapshot_json FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? AND revision=?',
          )
          .get(f.parent.id, paused.run_id, revision) as { snapshot_json: string };
        const snapshot = JSON.parse(row.snapshot_json);
        change(snapshot);
        const hash = canonicalJsonHash(snapshot);
        f.db
          .prepare(
            'UPDATE closure_pi_chapter_checkpoints SET snapshot_json=?,snapshot_hash=? WHERE parent_session_id=? AND run_id=? AND revision=?',
          )
          .run(JSON.stringify(snapshot), hash, f.parent.id, paused.run_id, revision);
        if (revision === aborted.revision)
          f.db
            .prepare(
              'UPDATE closure_pi_chapter_current SET snapshot_hash=? WHERE parent_session_id=?',
            )
            .run(hash, f.parent.id);
      };
      if (variant === 'missing-predecessor')
        f.db
          .prepare(
            'DELETE FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? AND run_id=? AND revision=?',
          )
          .run(f.parent.id, paused.run_id, paused.revision);
      if (variant === 'corrupt-predecessor')
        f.db
          .prepare(
            "UPDATE closure_pi_chapter_checkpoints SET snapshot_json='{' WHERE parent_session_id=? AND revision=?",
          )
          .run(f.parent.id, paused.revision);
      if (variant === 'predecessor-hash')
        f.db
          .prepare(
            'UPDATE closure_pi_chapter_checkpoints SET snapshot_hash=? WHERE parent_session_id=? AND revision=?',
          )
          .run('0'.repeat(64), f.parent.id, paused.revision);
      if (variant === 'not-paused-predecessor')
        changeVersion(paused.revision, (snapshot) => {
          snapshot.status = 'completed';
        });
      if (variant === 'changed-closeout')
        changeVersion(aborted.revision, (snapshot) => {
          snapshot.feedback = { forged: true };
        });
      if (variant === 'wrong-operation')
        f.db
          .prepare(
            'UPDATE closure_pi_chapter_checkpoints SET operation_json=? WHERE parent_session_id=? AND revision=?',
          )
          .run(
            JSON.stringify({ ...operation, originalRequestId: 'unrelated-original' }),
            f.parent.id,
            aborted.revision,
          );
      if (variant === 'wrong-revision')
        f.db
          .prepare(
            'UPDATE closure_pi_chapter_current SET revision=revision+1 WHERE parent_session_id=?',
          )
          .run(f.parent.id);
      if (variant === 'unrevoked')
        f.db
          .prepare(
            "UPDATE closure_pi_authority SET cancelled=0 WHERE scope='conversation' AND scope_id=?",
          )
          .run(map.conversation_id);
      if (variant === 'wrong-actor')
        f.db
          .prepare(
            "UPDATE closure_pi_authority SET actor='foreign-actor' WHERE scope='conversation' AND scope_id=?",
          )
          .run(map.conversation_id);
      if (variant === 'claimed')
        f.db
          .prepare(
            "UPDATE closure_pi_chapter_current SET claim_id='untrusted-claim' WHERE parent_session_id=?",
          )
          .run(f.parent.id);
      if (variant === 'active')
        f.db
          .prepare(
            "UPDATE closure_pi_chapter_current SET status='running' WHERE parent_session_id=?",
          )
          .run(f.parent.id);
      if (variant === 'producer-not-terminal' || variant === 'producer-generation-waiting') {
        const row = f.db
          .prepare(
            'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
          )
          .get(map.conversation_id, operation.originalRequestId) as { binding_json: string };
        const proof = JSON.parse(
          JSON.parse(row.binding_json).authority.revisions['closure.chapter-execution'],
        );
        const taskId = variant === 'producer-not-terminal' ? proof.toolTaskId : proof.taskId;
        const task = JSON.parse(
          (f.db.prepare('SELECT record FROM tasks WHERE id=?').get(taskId) as { record: string })
            .record,
        );
        task.state =
          variant === 'producer-not-terminal'
            ? { status: 'running' }
            : {
                status: 'waiting',
                checkpoint: {
                  phase: 'tools',
                  assistant: Number(proof.occurrence.sourceMessageId.slice(3)),
                  tools: [proof.toolTaskId],
                },
              };
        f.db.prepare('UPDATE tasks SET record=? WHERE id=?').run(JSON.stringify(task), taskId);
      }
      if (variant === 'unsettled-effect') {
        const producer = {
          version: 1,
          operation,
          role: 'chain-mutation',
          conversationId: map.conversation_id,
          requestId: operation.originalRequestId,
          invocationKey: 'unknown-effect',
          toolId: 'chapter_read',
          paramsHash: '0'.repeat(64),
          manifestRevision: 'owned-test-v1',
          lineage: [operation],
          params: {},
        };
        f.db
          .prepare(`INSERT INTO closure_pi_occurrences(occurrence_key,tool_id,origin,session_id,params_hash,manifest_revision,status,prepared_at_ms,authority_json)
        VALUES(?,?,?,?,?,?,'unknown',?,?)`)
          .run(
            'owned-unknown-effect',
            producer.toolId,
            'native-operation-tool',
            operation.sessionId,
            producer.paramsHash,
            producer.manifestRevision,
            Date.now(),
            JSON.stringify({
              revisions: { 'closure.native-tool-producer': JSON.stringify(producer) },
            }),
          );
      }
      const ledger = f.attempts();
      const versions = f.db
        .prepare(
          'SELECT * FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? ORDER BY revision',
        )
        .all(f.parent.id);
      const pointer = f.current();
      const fresh = await f.invoke('author:new-must-refuse', (author) => {
        if (variant === 'new-request') author.originalRequestId = 'author:original';
        if (variant === 'new-occurrence') author.toolOccurrence.callIndex++;
        if (variant === 'new-params') author.params.episodeId = 'not-the-committed-target';
        if (variant === 'new-revoked' || variant === 'new-capture-missing') {
          const own = f.db
            .prepare(
              "SELECT conversation_id FROM closure_pi_session_map WHERE project_path=? AND business_id=? AND map_kind='session'",
            )
            .get(f.projectPath, f.parent.id) as { conversation_id: string };
          if (variant === 'new-revoked')
            f.db
              .prepare(
                "UPDATE closure_pi_authority SET cancelled=1 WHERE scope='conversation' AND scope_id=?",
              )
              .run(own.conversation_id);
          else {
            const row = f.db
              .prepare(
                'SELECT binding_json FROM closure_pi_bindings WHERE conversation_id=? AND request_id=?',
              )
              .get(own.conversation_id, author.originalRequestId) as { binding_json: string };
            const binding = JSON.parse(row.binding_json);
            delete binding.authority.revisions['closure.operation'];
            f.db
              .prepare(
                'UPDATE closure_pi_bindings SET binding_json=? WHERE conversation_id=? AND request_id=?',
              )
              .run(JSON.stringify(binding), own.conversation_id, author.originalRequestId);
          }
        }
      });
      expect(fresh.summary, JSON.stringify(fresh.events)).toBeUndefined();
      expect(
        fresh.events.some((event) => event.kind === 'tool' && event.isError) ||
          fresh.result.status === 'error' ||
          fresh.result.status === 'aborted',
      ).toBe(true);
      expect(f.current()).toEqual(pointer);
      expect(
        f.db
          .prepare(
            'SELECT * FROM closure_pi_chapter_checkpoints WHERE parent_session_id=? ORDER BY revision',
          )
          .all(f.parent.id),
      ).toEqual(versions);
      expect(f.attempts().slice(0, ledger.length)).toEqual(ledger);
    },
  );
});
