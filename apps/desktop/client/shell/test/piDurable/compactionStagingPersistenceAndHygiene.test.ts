import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { InboxDoc } from '@earendil-works/pi-durable';
import { fauxAssistantMessage } from '@earendil-works/pi-ai';
import type {
  PiNativeTurnEvent,
  PiNativeTurnInput,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import { finiteHttpModelResolver } from './finiteModelResolver';
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    handleGenerateText: async (): Promise<never> => {
      throw new Error('compaction fixture: raw gateway dispatch reached');
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error('compaction fixture: raw gateway dispatch reached');
    },
    resolveModel: () => ({
      keyId: 'compact-fixture-key',
      modelId: 'compact-fixture-model',
      protocol: 'openai-compatible',
      capability: 'text',
    }),
    resolveSummaryModel: () => ({
      keyId: 'compact-fixture-key',
      modelId: 'compact-fixture-model',
      protocol: 'openai-compatible',
      capability: 'text',
    }),
  })),
);
import {
  CLOSURE_PI_HOST_SCHEMA_VERSION,
  PiStalePlacementError,
  openClosurePiDurableRuntime,
  type ClosurePiDurableRuntime,
} from '../../main/runtime/piDurable';
import { withdrawStaleQueuedCompactions } from '@closure/pi-runtime-host/runtime/piDurable/compactionInboxHygiene';
import { createWorkbenchPorts } from '../../main/runtime/piDurable/workbenchHost';
import { WorkbenchInputLine } from '@closure/pi-runtime-host/runtime/piDurable/workbenchInputLine';
import { workbenchMessageRequestId } from '@closure/pi-runtime-host/runtime/piDurable/workbenchMessages';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import type { Json } from '@closure/shared-contracts';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import {
  carrierMetadata,
  dbPathIn,
  fauxModelRef,
  makeFauxModels,
  makeTempDir,
  openRuntimeFixture,
  rmBestEffort,
  scriptAnswer,
} from './piDurableFixture';

const SUMMARY_PREFIX =
  'The conversation history before this point was compacted into the following summary:\n\n<summary>\n';
const SUMMARY_SUFFIX = '\n</summary>';

const MODEL_KEY_ID = 'compact-fixture-key';
const MODEL_ID = 'compact-fixture-model';
const MODEL_USAGE = { promptTokens: 12, completionTokens: 6, totalTokens: 18 } as const;

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function compactionEntryDraft(head: string, summaryText: string) {
  return {
    kind: 'pi.compaction',
    head: Number(head),
    model: [
      {
        role: 'user' as const,
        content: [{ type: 'text' as const, text: SUMMARY_PREFIX + summaryText + SUMMARY_SUFFIX }],
        timestamp: 1,
      },
    ],
  };
}

function compactionRecord(conversationId: number, head: string, summaryText: string): unknown {
  return {
    kind: 'pi.compaction',
    conversationId: String(conversationId),
    head,
    model: [
      {
        role: 'user',
        content: [{ type: 'text', text: SUMMARY_PREFIX + summaryText + SUMMARY_SUFFIX }],
        timestamp: 1,
      },
    ],
  };
}

async function collect(stream: AsyncIterable<object>): Promise<object[]> {
  const events: object[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

async function placeEntry(
  rt: ClosurePiDurableRuntime,
  conversationId: number,
  record: unknown,
  submissionTaskId?: string,
): Promise<number> {
  return rt.adapter.transaction(async (tx) => {
    const meta = await tx.get<{ next_id: string; next_seq: number }>(
      'SELECT next_id, next_seq FROM durable_metadata WHERE singleton = 1',
    );
    const id = Number(meta?.next_id);
    const seq = Number(meta?.next_seq);
    await tx.run("INSERT INTO record_ids (id, record_type) VALUES (?, 'entry')", id);
    await tx.run(
      'INSERT INTO entries (id, conversation_id, head, commit_seq, record) VALUES (?, ?, NULL, ?, ?)',
      id,
      conversationId,
      seq,
      JSON.stringify(record),
    );
    let nextId = id + 1;
    if (submissionTaskId !== undefined) {
      const requestId = `compaction:${submissionTaskId}`;
      const submissionId = id + 1;
      nextId = id + 2;
      await tx.run(
        "INSERT INTO record_ids (id, record_type) VALUES (?, 'submission')",
        submissionId,
      );
      await tx.run(
        `INSERT INTO submissions (id, conversation_id, request_id, status, record) VALUES (?, ?, ?, 'done', ?)`,
        submissionId,
        conversationId,
        requestId,
        JSON.stringify({
          id: submissionId,
          conversationId: String(conversationId),
          requestId,
          type: 'write',
          status: 'done',
          entry: id,
        }),
      );
    }
    await tx.run(
      'UPDATE durable_metadata SET next_id = ?, next_seq = ? WHERE singleton = 1',
      String(nextId),
      seq + 1,
    );
    return id;
  });
}

async function runSummaryAttempt(
  rt: ClosurePiDurableRuntime,
  faux: ReturnType<typeof makeFauxModels>['faux'],
  conversationId: number,
  task: number,
  firstKept: string,
  responseId: string,
  summaryText: string,
): Promise<void> {
  scriptAnswer(faux, summaryText, responseId);
  const events = await collect(
    rt.models.streamSimple(
      faux.models[0]!,
      { messages: [{ role: 'user', content: 'summarize', timestamp: 1 }] } as never,
      carrierMetadata({
        conversationId,
        task,
        phase: 'compaction-summary',
        firstKept,
        model: { provider: 'faux', modelId: faux.models[0]!.id },
      }),
    ),
  );
  expect(events.some((e) => (e as { type?: string }).type === 'done')).toBe(true);
}

async function runFailedSummaryAttempt(
  rt: ClosurePiDurableRuntime,
  faux: ReturnType<typeof makeFauxModels>['faux'],
  conversationId: number,
  task: number,
  firstKept: string,
  responseId: string,
): Promise<void> {
  faux.setResponses([
    fauxAssistantMessage('partial failure', {
      stopReason: 'error',
      errorMessage: 'faux: upstream 500',
      responseId,
    }),
  ]);
  const events = await collect(
    rt.models.streamSimple(
      faux.models[0]!,
      { messages: [{ role: 'user', content: 'summarize', timestamp: 1 }] } as never,
      carrierMetadata({
        conversationId,
        task,
        phase: 'compaction-summary',
        firstKept,
        model: { provider: 'faux', modelId: faux.models[0]!.id },
      }),
    ),
  );
  expect(events.some((e) => (e as { type?: string }).type === 'error')).toBe(true);
}

/**
 * Queue a `pi.compaction` write submission directly into `submissions` + `InboxDoc` in the exact
 * shape upstream `admitSubmission` produces when a conversation is busy.
 */
async function queueCompactionWriteInInbox(
  rt: ClosurePiDurableRuntime,
  conversationId: number,
  taskId: string,
  head: string,
  summaryText: string,
): Promise<number> {
  const conv = (await rt.harness.conversation(conversationId as never, BACKGROUND_CONTEXT))!;
  const entry = compactionEntryDraft(head, summaryText);
  const requestId = `compaction:${taskId}`;
  return conv.commit(async (tx) => {
    const created = await tx.createSubmission({
      conversationId: conversationId as never,
      requestId,
      type: 'write',
      status: 'queued',
    });
    const inbox = await tx.doc(InboxDoc, conversationId as never);
    inbox.items.push({ id: created.id, mode: 'write', entry: entry as never });
    return created.id;
  }, BACKGROUND_CONTEXT);
}

const dir = makeTempDir('pi-compaction-v20-');
const modelConfigDir = mkdtempSync(join(tmpdir(), 'pi-compaction-v20-modelcfg-'));
_setModelConfigDirForTest(modelConfigDir);
const openedHosts: ClosureDialogueHost[] = [];

afterEach(async () => {
  while (openedHosts.length > 0) {
    const host = openedHosts.pop();
    if (host !== undefined) await host.close();
  }
});

afterAll(() => {
  _setModelConfigDirForTest(null);
  rmBestEffort(dir);
  try {
    rmSync(modelConfigDir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Best-effort cleanup on Windows.
  }
});

function makeTurnInput(
  projectPath: string,
  sessionId: string,
  requestId: string,
  userContent: string,
  events: PiNativeTurnEvent[],
): PiNativeTurnInput {
  return {
    sessionId,
    projectPath,
    userContent,
    requestId,
    tools: [],
    modelRef: { keyId: MODEL_KEY_ID, modelId: MODEL_ID },
    permissionMode: 'default',
    abort: new AbortController().signal,
    onEvent: (event) => events.push(event),
  };
}

describe('v20 compaction staging persistence & pre-submit stale queued compaction hygiene', () => {
  it('persists staging + attempt_id across runtime restart, trims overflow, retains row on ROLLBACK, and deletes in-tx on COMMIT', async () => {
    const dbPath = dbPathIn(dir, 'restart-persist.sqlite');
    const fm1 = makeFauxModels();
    const rt1 = await openRuntimeFixture({ dbPath, models: fm1.models });
    let conversationId = '';
    let convIdNum = 0;
    let firstKept = '';
    let boundAttemptId = '';
    const summaryText = 'SUMMARY: survives restart cleanly SUMMARY_END';

    try {
      const schemaRow = await rt1.adapter.get<{ version: number }>(
        'SELECT version FROM closure_pi_host_schema WHERE singleton = 1',
      );
      expect(schemaRow?.version).toBe(CLOSURE_PI_HOST_SCHEMA_VERSION);
      expect(CLOSURE_PI_HOST_SCHEMA_VERSION).toBeGreaterThanOrEqual(20);

      const conv = await rt1.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm1.faux) },
      });
      convIdNum = conv.id;
      conversationId = String(conv.id);
      const source1 = await placeEntry(rt1, conv.id, { kind: 'pi.message', text: 's1' });
      const anchor = await placeEntry(rt1, conv.id, { kind: 'pi.message', text: 'anchor' });
      firstKept = String(anchor);

      // Stage 4 tasks to verify SQLite MAX_PER_CONVERSATION = 3 overflow cleanup.
      await rt1.compaction.stageQueued({
        conversationId,
        taskId: '101',
        reason: 'threshold',
        entryIds: [String(source1), firstKept],
        firstKept,
        now: 100,
      });
      await rt1.compaction.stageQueued({
        conversationId,
        taskId: '102',
        reason: 'threshold',
        entryIds: [String(source1), firstKept],
        firstKept,
        now: 200,
      });
      await rt1.compaction.stageQueued({
        conversationId,
        taskId: '103',
        reason: 'threshold',
        entryIds: [String(source1), firstKept],
        firstKept,
        now: 300,
      });
      await rt1.compaction.stageQueued({
        conversationId,
        taskId: '104',
        reason: 'threshold',
        entryIds: [String(source1), firstKept],
        firstKept,
        now: 400,
      });

      const persistedBeforeAttempt = await rt1.adapter.all<{ task_id: string }>(
        'SELECT task_id FROM closure_pi_compaction_staging WHERE conversation_id = ? ORDER BY staged_at_ms DESC',
        conversationId,
      );
      expect(persistedBeforeAttempt.map((r) => r.task_id)).toEqual(['104', '103', '102']);

      // Failed summary attempt binds and then atomically clears attempt_id back to NULL in SQLite.
      await runFailedSummaryAttempt(rt1, fm1.faux, conv.id, 104, firstKept, 'r-fail-104');
      const afterFailRow = await rt1.adapter.get<{ attempt_id: string | null }>(
        'SELECT attempt_id FROM closure_pi_compaction_staging WHERE conversation_id = ? AND task_id = ?',
        conversationId,
        '104',
      );
      expect(afterFailRow?.attempt_id).toBeNull();

      // Successful summary attempt binds attempt_id in SQLite in the same admission tx.
      await runSummaryAttempt(rt1, fm1.faux, conv.id, 104, firstKept, 'r-ok-104', summaryText);
      const afterOkRow = await rt1.adapter.get<{ attempt_id: string | null }>(
        'SELECT attempt_id FROM closure_pi_compaction_staging WHERE conversation_id = ? AND task_id = ?',
        conversationId,
        '104',
      );
      expect(afterOkRow?.attempt_id).toBeTruthy();
      boundAttemptId = afterOkRow!.attempt_id!;
    } finally {
      await rt1.close();
    }

    // Reopen fresh runtime (zero in-memory state) and verify hydration + rollback/commit atomicity.
    const fm2 = makeFauxModels();
    const rt2 = await openRuntimeFixture({
      dbPath,
      models: fm2.models,
    });
    try {
      const hydrated = rt2.compaction.pending(conversationId);
      expect(hydrated.map((s) => s.taskId)).toEqual(['104', '103', '102']);
      expect(hydrated[0]?.attemptId).toBe(boundAttemptId);
      expect(hydrated[0]?.firstKept).toBe(firstKept);
      expect(hydrated[0]?.qualification).toBeDefined();

      // Rollback on mismatched text preserves both SQLite staging row and in-memory staging.
      await expect(
        placeEntry(rt2, convIdNum, compactionRecord(convIdNum, firstKept, 'WRONG SUMMARY'), '104'),
      ).rejects.toBeInstanceOf(PiStalePlacementError);
      const stillInDb = await rt2.adapter.get<{ task_id: string }>(
        'SELECT task_id FROM closure_pi_compaction_staging WHERE conversation_id = ? AND task_id = ?',
        conversationId,
        '104',
      );
      expect(stillInDb?.task_id).toBe('104');
      expect(rt2.compaction.pending(conversationId).some((s) => s.taskId === '104')).toBe(true);

      // Matching placement after restart commits provenance and deletes the SQLite staging row in the same tx.
      const entryId = await placeEntry(
        rt2,
        convIdNum,
        compactionRecord(convIdNum, firstKept, summaryText),
        '104',
      );
      const provenance = await rt2.adapter.get<{ attempt_id: string; summary_sha256: string }>(
        'SELECT attempt_id, summary_sha256 FROM closure_pi_compaction WHERE summary_entry_id = ?',
        String(entryId),
      );
      expect(provenance?.attempt_id).toBe(boundAttemptId);
      expect(provenance?.summary_sha256).toBe(
        sha256(SUMMARY_PREFIX + summaryText + SUMMARY_SUFFIX),
      );

      const deletedInDb = await rt2.adapter.get<{ task_id: string }>(
        'SELECT task_id FROM closure_pi_compaction_staging WHERE conversation_id = ? AND task_id = ?',
        conversationId,
        '104',
      );
      expect(deletedInDb).toBeUndefined();
      expect(rt2.compaction.pending(conversationId).map((s) => s.taskId)).toEqual(['103', '102']);
    } finally {
      await rt2.close();
    }
  });

  it('self-heals poisoned queued compaction across restart for both no-staging (v19 legacy) and qualification-drift via dialogueHost.runNativeTurn', async () => {
    for (const mode of ['no-staging', 'qualification-drift'] as const) {
      const projectPath = join(dir, `heal-${mode}`);
      mkdirSync(projectPath, { recursive: true });
      const responses: TextGenerationResponse[] = [
        { model: MODEL_ID, text: 'Turn 1 reply.', finishReason: 'stop', usage: { ...MODEL_USAGE } },
        {
          model: MODEL_ID,
          text: 'Turn 2 recovered.',
          finishReason: 'stop',
          usage: { ...MODEL_USAGE },
        },
      ];
      const dispatch = async (_call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
        const next = responses.shift();
        if (!next) throw new Error('script exhausted');
        return next;
      };

      const host1 = await openClosureDialogueHost({
        resolveExternalModel: finiteHttpModelResolver([{ keyId: MODEL_KEY_ID, modelId: MODEL_ID }]),
        projectPath,
        gateway: createGatewayModels({ gatewayDispatch: dispatch }),
      });
      openedHosts.push(host1);

      const sessionId = `session-${mode}`;
      const turn1Events: PiNativeTurnEvent[] = [];
      const turn1 = await host1.ports.runNativeTurn(
        makeTurnInput(projectPath, sessionId, `req-${mode}-1`, 'Hello chapter 1', turn1Events),
        async () => ({ output: 'ok', isError: false }),
      );
      expect(turn1.status).toBe('completed');
      await host1.close();
      openedHosts.pop();

      // Open the underlying runtime directly (matching the dialogueHost's actor) to plant the exact queued compaction write in pi.inbox.
      const dbPath = join(projectPath, '.closure', 'runtime', 'pi-durable.sqlite');
      const fmProbe = makeFauxModels();
      const rtProbe = await openClosurePiDurableRuntime({
        dbPath,
        models: fmProbe.models,
        openMode: 'existing-only',
        ownerId: 'probe-owner',
        actor: 'probe-actor',
        projectPath,
      });
      let authActor = 'test-actor';
      try {
        const authRow = await rtProbe.adapter.get<{ actor: string }>(
          "SELECT actor FROM closure_pi_authority WHERE scope = 'conversation' LIMIT 1",
        );
        if (authRow?.actor) authActor = authRow.actor;
      } finally {
        await rtProbe.close();
      }
      const fm = makeFauxModels();
      const rtSeed = await openClosurePiDurableRuntime({
        dbPath,
        models: fm.models,
        openMode: 'existing-only',
        ownerId: 'seed-owner',
        projectPath,
        actor: authActor,
      });
      let convId = 0;
      let poisonedSubId = 0;
      let entriesBeforeTurn2 = 0;
      try {
        const mapRow = await rtSeed.adapter.get<{ conversation_id: string }>(
          "SELECT conversation_id FROM closure_pi_session_map WHERE map_kind = 'session' AND business_id = ?",
          sessionId,
        );
        expect(mapRow).toBeDefined();
        convId = Number(mapRow!.conversation_id);
        const existingEntries = await rtSeed.adapter.all<{ id: number }>(
          'SELECT id FROM entries WHERE conversation_id = ? ORDER BY id ASC',
          convId,
        );
        expect(existingEntries.length).toBeGreaterThanOrEqual(2);
        entriesBeforeTurn2 = existingEntries.length;
        const firstKept = String(existingEntries.at(-1)!.id);
        const summaryText = `SUMMARY: queued before crash (${mode}) SUMMARY_END`;

        if (mode === 'qualification-drift') {
          await rtSeed.compaction.stageQueued({
            conversationId: String(convId),
            taskId: '1088',
            reason: 'threshold',
            entryIds: existingEntries.map((e) => String(e.id)),
            firstKept,
            now: 1000,
          });
          // Verify a valid stage-time qualification snapshot was actually persisted (not null).
          expect(rtSeed.compaction.pending(String(convId))[0]?.qualification).toBeDefined();
          await rtSeed.compaction.noteSummaryAttemptQueued(
            String(convId),
            '1088',
            firstKept,
            'att-1088',
          );
          await rtSeed.adapter.transactionSyncQueued((tx) => {
            tx.runSync(
              `INSERT INTO closure_pi_attempts
               (attempt_id, conversation_id, task_id, phase, model_provider, model_id, status, admitted_at_ms, summary_text_sha256)
               VALUES (?, ?, ?, 'compaction-summary', ?, ?, 'settled', 1000, ?)`,
              'att-1088',
              String(convId),
              '1088',
              MODEL_KEY_ID,
              MODEL_ID,
              sha256(summaryText),
            );
          });
        }
        poisonedSubId = await queueCompactionWriteInInbox(
          rtSeed,
          convId,
          '1088',
          firstKept,
          summaryText,
        );
      } finally {
        await rtSeed.close();
      }

      // Reopen dialogueHost (simulating fresh process start) and send Turn 2.
      const host2 = await openClosureDialogueHost({
        resolveExternalModel: finiteHttpModelResolver([{ keyId: MODEL_KEY_ID, modelId: MODEL_ID }]),
        projectPath,
        gateway: createGatewayModels({ gatewayDispatch: dispatch }),
      });
      openedHosts.push(host2);

      const turn2Events: PiNativeTurnEvent[] = [];
      const turn2 = await host2.ports.runNativeTurn(
        makeTurnInput(projectPath, sessionId, `req-${mode}-2`, 'Continue chapter 2', turn2Events),
        async () => ({ output: 'ok', isError: false }),
      );
      expect(turn2.status).toBe('completed');
      if (turn2.status === 'completed') {
        expect(turn2.answerEntryId).toMatch(/^\d+$/);
      }
      await host2.close();
      openedHosts.pop();

      // Verify post-recovery SQLite state: submission aborted, inbox empty, audit logged, history lossless, latch=0.
      const rtCheck = await openClosurePiDurableRuntime({
        dbPath,
        models: makeFauxModels().models,
        openMode: 'existing-only',
        ownerId: 'check-owner',
        actor: authActor,
        projectPath,
      });
      try {
        const subRow = await rtCheck.adapter.get<{ status: string; record: string }>(
          'SELECT status, record FROM submissions WHERE id = ?',
          poisonedSubId,
        );
        expect(subRow?.status).toBe('unanswered');
        expect(JSON.parse(subRow!.record).reason).toBe('aborted');

        const inboxAfter = await rtCheck.harness.snapshot(
          InboxDoc,
          convId as never,
          BACKGROUND_CONTEXT,
        );
        expect(inboxAfter?.items ?? []).toEqual([]);

        const stagingLeft = await rtCheck.adapter.all<{ task_id: string }>(
          'SELECT task_id FROM closure_pi_compaction_staging WHERE conversation_id = ?',
          String(convId),
        );
        expect(stagingLeft).toEqual([]);

        const boundary = await rtCheck.adapter.get<{ action: string; reason: string }>(
          "SELECT action, reason FROM closure_pi_boundary WHERE conversation_id = ? AND kind = 'compaction-placement' ORDER BY seq DESC LIMIT 1",
          String(convId),
        );
        expect(boundary?.action).toBe('hold');
        expect(boundary?.reason).toContain(`stale-queued-withdrawn (${mode})`);
        if (mode === 'qualification-drift') {
          expect(boundary?.reason).toMatch(/inputRevision|basisEpoch|cancelGeneration/);
        }

        const latch = await rtCheck.adapter.get<{ latched: number }>(
          'SELECT latched FROM closure_pi_admission_latch WHERE singleton = 1',
        );
        expect(latch?.latched).toBe(0);

        const entriesAfter = await rtCheck.adapter.all<{ id: number; record: string }>(
          'SELECT id, record FROM entries WHERE conversation_id = ? ORDER BY id ASC',
          convId,
        );
        expect(entriesAfter.length).toBeGreaterThanOrEqual(entriesBeforeTurn2 + 2);
        expect(entriesAfter.some((row) => row.record.includes('Turn 2 recovered.'))).toBe(true);
      } finally {
        await rtCheck.close();
      }
    }
  });

  it('conservation guards: forged placement still throws PiStalePlacementError; valid queued compaction and non-compaction inbox items are never withdrawn', async () => {
    const dbPath = dbPathIn(dir, 'conservation.sqlite');
    const fm = makeFauxModels();
    const rt = await openRuntimeFixture({ dbPath, models: fm.models });
    let rootConvId = 0;
    try {
      const conv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      rootConvId = conv.id;
      const { anchor } = await conv.commit(async (tx) => {
        const s1 = await tx.appendEntry(conv.id, {
          kind: 'pi.message',
          data: { text: 'm1' },
        });
        const a = await tx.appendEntry(conv.id, {
          kind: 'pi.message',
          data: { text: 'm2' },
        });
        return { source1: s1.id, anchor: a.id };
      }, BACKGROUND_CONTEXT);
      const firstKept = String(anchor);

      // Guard 1: Direct forged placement without staging still fails closed in correlate().
      const forged = await conv
        .commit(async (tx) => {
          const entry = await tx.appendEntry(
            conv.id,
            compactionEntryDraft(firstKept, 'FORGED') as never,
          );
          await tx.createSubmission({
            conversationId: conv.id,
            requestId: 'compaction:999',
            type: 'write',
            status: 'done',
            entry: entry.id,
          });
        }, BACKGROUND_CONTEXT)
        .then(
          () => undefined,
          (err: unknown) => err,
        );
      expect(forged).toBeDefined();
    } finally {
      // Intentional forged placement triggers SessionImpl storage_failed (closing storage/adapter).
      await rt.close().catch(() => undefined);
    }

    // Reopen fresh runtime to verify Guard 1 persisted zero writes + boundary audit, and run Guard 2.
    const fm2 = makeFauxModels();
    const rt2 = await openRuntimeFixture({
      dbPath,
      models: fm2.models,
    });
    try {
      const conv = (await rt2.harness.conversation(rootConvId as never, BACKGROUND_CONTEXT))!;
      const conversationId = String(conv.id);
      const forgedCount = await rt2.adapter.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM closure_pi_compaction',
      );
      expect(Number(forgedCount?.n)).toBe(0);
      const forgedBoundary = await rt2.adapter.get<{ reason: string }>(
        "SELECT reason FROM closure_pi_boundary WHERE conversation_id = ? AND kind = 'compaction-placement' ORDER BY seq DESC LIMIT 1",
        conversationId,
      );
      expect(forgedBoundary?.reason).toContain('no-staging');
      expect(rt2.services.isLatched()).toBe(false);
      const existingEntries = await rt2.adapter.all<{ id: number }>(
        'SELECT id FROM entries WHERE conversation_id = ? ORDER BY id ASC',
        conv.id,
      );
      const source1 = existingEntries[0]!.id;
      const firstKept = String(existingEntries.at(-1)!.id);

      const validSummary = 'SUMMARY: valid non-drifted compaction SUMMARY_END';
      await rt2.compaction.stageQueued({
        conversationId,
        taskId: '201',
        reason: 'threshold',
        entryIds: [String(source1), firstKept],
        firstKept,
        now: 10,
      });
      await runSummaryAttempt(rt2, fm2.faux, conv.id, 201, firstKept, 'r-valid-201', validSummary);

      const validSubId = await queueCompactionWriteInInbox(
        rt2,
        conv.id,
        '201',
        firstKept,
        validSummary,
      );
      const staleSubId = await queueCompactionWriteInInbox(
        rt2,
        conv.id,
        '202',
        firstKept,
        'SUMMARY: missing staging task 202 SUMMARY_END',
      );

      // Also enqueue a non-compaction write and a user followUp input into InboxDoc.
      const { noteSubId, followUpSubId } = await conv.commit(async (tx) => {
        const note = await tx.createSubmission({
          conversationId: conv.id,
          requestId: 'custom-note:1',
          type: 'write',
          status: 'queued',
        });
        const followUp = await tx.createSubmission({
          conversationId: conv.id,
          requestId: 'user-followup:1',
          type: 'input',
          status: 'queued',
        });
        const inbox = await tx.doc(InboxDoc, conv.id);
        inbox.items.push(
          {
            id: note.id,
            mode: 'write',
            entry: {
              kind: 'closure.test-note',
              model: [{ role: 'user', content: 'note', timestamp: 1 }],
            } as never,
          },
          { id: followUp.id, mode: 'followUp', content: 'queued user text' },
        );
        return { noteSubId: note.id, followUpSubId: followUp.id };
      }, BACKGROUND_CONTEXT);

      const withdrawn = await withdrawStaleQueuedCompactions(
        rt2,
        conv.id,
        BACKGROUND_CONTEXT,
        Date.now(),
      );
      expect(withdrawn.map((w) => w.submissionId)).toEqual([staleSubId]);
      expect(withdrawn[0]?.reason).toBe('origin-staging-missing');

      const inboxAfter = await rt2.harness.snapshot(InboxDoc, conv.id, BACKGROUND_CONTEXT);
      expect(inboxAfter?.items.map((item) => item.id)).toEqual([
        validSubId,
        noteSubId,
        followUpSubId,
      ]);

      // Submitting a normal idle input now triggers applyBoundary, placing the valid queued
      // compaction, the non-compaction write, and the queued followUp cleanly!
      fm2.faux.setResponses([
        fauxAssistantMessage('answer for queued followUp', { responseId: 'r-after-valid-1' }),
        fauxAssistantMessage('answer after valid compaction', { responseId: 'r-after-valid-2' }),
      ]);
      const userSub = await conv.submit(
        { type: 'input', content: 'next prompt', requestId: 'after-valid-compaction' },
        BACKGROUND_CONTEXT,
      );
      const settled = await userSub.wait(BACKGROUND_CONTEXT);
      expect(settled.status).toBe('done');

      const provenance = await rt2.adapter.get<{ first_kept: string; summary_sha256: string }>(
        'SELECT first_kept, summary_sha256 FROM closure_pi_compaction WHERE conversation_id = ?',
        conversationId,
      );
      expect(provenance?.first_kept).toBe(firstKept);
      expect(provenance?.summary_sha256).toBe(
        sha256(SUMMARY_PREFIX + validSummary + SUMMARY_SUFFIX),
      );
      expect(rt2.compaction.pending(conversationId)).toEqual([]);
    } finally {
      await rt2.close();
    }
  });

  it('non-executeTurn model-bearing write (workbenchHost.notifyParent) withdraws poisoned queued compaction without failing Session', async () => {
    const projectPath = join(dir, 'non-turn-notify-parent');
    mkdirSync(projectPath, { recursive: true });
    const dbPath = dbPathIn(dir, 'non-turn-notify-parent.sqlite');
    const fm = makeFauxModels();
    const rt = await openClosurePiDurableRuntime({
      dbPath,
      models: fm.models,
      openMode: 'create',
      ownerId: 'wb-owner',
      actor: 'wb-actor',
      projectPath,
    });
    try {
      const parentConv = await rt.harness.root(BACKGROUND_CONTEXT, {
        agent: { model: fauxModelRef(fm.faux) },
      });
      const { anchor } = await parentConv.commit(async (tx) => {
        const a = await tx.appendEntry(parentConv.id, {
          kind: 'pi.message',
          data: { text: 'parent-history' },
        });
        return { anchor: a.id };
      }, BACKGROUND_CONTEXT);
      const childConv = await parentConv.fork(
        anchor,
        { ownership: { kind: 'ownerless' } },
        BACKGROUND_CONTEXT,
      );

      await rt.adapter.transactionSyncQueued((tx) => {
        tx.runSync(
          `INSERT INTO closure_pi_session_map (project_path, map_kind, business_id, conversation_id, created_at_ms, parent_business_id)
           VALUES (?, 'session', 'parent-sess', ?, 1000, NULL),
                  (?, 'child', 'child-sess', ?, 1000, 'parent-sess')`,
          projectPath,
          String(parentConv.id),
          projectPath,
          String(childConv.id),
        );
      });

      // Plant a poisoned queued pi.compaction write (no-staging) in the idle parent conversation's inbox.
      const poisonedSubId = await queueCompactionWriteInInbox(
        rt,
        parentConv.id,
        '3099',
        String(anchor),
        'SUMMARY: poisoned parent compaction SUMMARY_END',
      );

      const wbPorts = createWorkbenchPorts({
        projectPath,
        actor: 'wb-actor',
        now: () => 2000,
        bootstrapArchiveOwner: async () => undefined,
        prepareEffect: async () => ({}),
        qualifySupplement: () => undefined,
        host: async () => ({
          runtime: rt,
          context: BACKGROUND_CONTEXT,
          activeTurns: new Map(),
        }),
        workId: () => 'work-1',
        inputs: new WorkbenchInputLine(),
      });

      const messageInput = {
        id: 'wb-msg-1',
        text: 'author follow-up steering',
        target: {
          conversationId: String(childConv.id),
          parentSessionId: 'parent-sess',
          taskId: '1',
          attemptId: 'att-child-1',
          inputRevision: 1,
          operation: {
            projectPath,
            sessionId: 'child-sess',
            originalRequestId: 'child-req-1',
          },
        },
      };

      // Seed the child workbench message acceptance entry + submission so readNativeWorkbenchMessage
      // resolves the child receipt and invokes notifyParent() against the poisoned parent conversation.
      await childConv.commit(async (tx) => {
        await tx.appendEntry(childConv.id, {
          kind: 'closure.workbench-input-accepted',
          data: {
            id: messageInput.id,
            inputHash: canonicalJsonHash(messageInput as unknown as Json),
            input: JSON.parse(JSON.stringify(messageInput)),
          },
        });
        await tx.createSubmission({
          conversationId: childConv.id,
          requestId: workbenchMessageRequestId(messageInput.id),
          type: 'input',
          status: 'queued',
        });
      }, BACKGROUND_CONTEXT);

      // readNativeWorkbenchMessage invokes notifyParent() which submits a model-bearing
      // `closure.workbench-child-notification` write directly to the idle parent conversation,
      // completely bypassing executeTurn().
      const messageReceipt = await wbPorts.readNativeWorkbenchMessage!(messageInput);
      expect(messageReceipt.parentNotification).toBe('recorded');

      // Poisoned submission was cleanly withdrawn and parent inbox is empty.
      const subRow = await rt.adapter.get<{ status: string; record: string }>(
        'SELECT status, record FROM submissions WHERE id = ?',
        poisonedSubId,
      );
      expect(subRow?.status).toBe('unanswered');
      expect(JSON.parse(subRow!.record).reason).toBe('aborted');

      const inboxAfter = await rt.harness.snapshot(InboxDoc, parentConv.id, BACKGROUND_CONTEXT);
      expect(inboxAfter?.items ?? []).toEqual([]);

      // Parent notification entry committed cleanly and Session/Harness stayed alive.
      const notifEntry = await rt.adapter.get<{ record: string }>(
        `SELECT record FROM entries WHERE conversation_id = ? AND record LIKE '%"kind":"closure.workbench-child-notification"%'`,
        parentConv.id,
      );
      expect(notifEntry).toBeDefined();
      expect(notifEntry!.record).toContain('author follow-up steering');

      const boundary = await rt.adapter.get<{ reason: string }>(
        "SELECT reason FROM closure_pi_boundary WHERE conversation_id = ? AND kind = 'compaction-placement' ORDER BY seq DESC LIMIT 1",
        String(parentConv.id),
      );
      expect(boundary?.reason).toContain('stale-queued-withdrawn (no-staging)');
      expect(rt.services.isLatched()).toBe(false);
    } finally {
      await rt.close();
    }
  });
});
