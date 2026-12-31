import { afterEach, describe, expect, it } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Json } from '@closure/shared-contracts';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { isFailedNoEffectOperationSettlement } from '@closure/pi-runtime-host/runtime/piDurable/nativeChapterReadHelpers';
import { trackActiveDispatchingOccurrence } from '@closure/pi-runtime-host/runtime/piDurable/derivedSummaryRegistry';
import '../../main/atlas/agentOperationRecords';
import {
  assertNativeOperationToolsSettledInTx,
  currentNativeToolOccurrence,
  executeNativeOperationTool,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeSourceHash,
  type NativeToolProducer,
} from '../../main/runtime/piDurable/nativeOperationTool';
import {
  readNativeChapterSourceReceiptsInTx,
  type NativeChapterSourceOccurrenceRow,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { createPreparationSourceValidator } from '../../main/runtime/piDurable/dialogueHost/kernel/kernelRuntimePostOpen';
import { assetCardsUpdateHandler } from '../../main/ipc/toolHandlers/assetCardsHandlers';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';

const opened: BetterSqliteAdapter[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createFixture(projectPath = '/proj/rice-shower') {
  const adapter = BetterSqliteAdapter.open(':memory:');
  opened.push(adapter);
  adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
  const authority = new ClosurePiAuthority(adapter, {
    defaultActor: 'author',
    defaultProjectPath: projectPath,
  });
  const services = new PiGatewayServices(adapter, { authority, actor: 'author', projectPath });
  const runOp = <T>(producer: NativeToolProducer, execute: () => Promise<T>) =>
    executeNativeOperationTool({
      adapter,
      authority,
      services,
      actor: 'author',
      projectPath,
      producer,
      params: producer.params,
      qualify: () => {},
      execute,
    });
  return { adapter, authority, services, runOp };
}

function makeProducer(
  projectPath: string,
  conversationId: string,
  toolId: string,
  callId: string,
  params: Json,
): NativeToolProducer {
  const operation = { projectPath, sessionId: 'sess-p01', originalRequestId: 'req-p01' };
  return {
    version: 1,
    operation,
    role: 'dialogue-leader',
    conversationId,
    requestId: 'req-p01',
    invocationKey: `turn:${conversationId}:req-p01:${callId}`,
    toolId,
    paramsHash: nativeSourceHash(params),
    manifestRevision: 'manifest-v1',
    toolOccurrence: {
      kind: 'live-tool',
      sourceMessageId: 'pi@234',
      callId,
      callIndex: 0,
      toolName: toolId,
    },
    lineage: [operation],
    params,
  };
}

describe('P0-1 regression: native-chapter-source-occurrence-unsettled', () => {
  it('#P0-1a: asset_cards_update CUSTOM_DETAILS_SCHEMA_INVALID settles as failed-no-effect and keeps uncertain guards fail-closed', async () => {
    const projectDir = mkdtempSync(path.join(tmpdir(), 'closure-p01a-cards-'));
    tempDirs.push(projectDir);
    saveProject(projectDir, createEmptyProjectDocument('测试项目', 'novel'));
    const { adapter, runOp } = createFixture(projectDir);

    const params: Json = {
      autoApply: true,
      actions: [
        {
          op: 'add_card',
          card: {
            id: 'char-bad-details',
            type: 'character',
            name: '测试角色',
            details: { badNested: { deep: true } },
          },
        },
      ],
    };
    const producer = makeProducer(projectDir, '10', 'asset_cards_update', 'call-bad', params);
    const res = await runOp(producer, () =>
      assetCardsUpdateHandler({
        params: params as Record<string, unknown>,
        projectDir,
        sessionId: 'sess-p01',
        abort: new AbortController().signal,
      }),
    );

    expect((res as { isError?: boolean }).isError).toBe(true);
    expect(res.metadata).toMatchObject({
      ok: false,
      applied: false,
      code: 'CUSTOM_DETAILS_SCHEMA_INVALID',
      nativeLeafDisposition: { status: 'failed-no-effect' },
    });

    const rows = adapter.transactionSync((tx) =>
      tx.allSync<NativeChapterSourceOccurrenceRow>(
        'SELECT occurrence_key, tool_id, origin, session_id, params_hash, manifest_revision, status, authority_json, evidence_json, result_json FROM closure_pi_occurrences',
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('failed-no-effect');
    expect(
      adapter.transactionSync((tx) =>
        readNativeChapterSourceReceiptsInTx(tx, {
          operation: producer.operation,
          actor: 'author',
          projectPath: projectDir,
          sessionIds: [rows[0].session_id],
          qualifyOccurrence: () => true,
        }),
      ),
    ).toEqual([]);

    const base = {
      toolId: 'asset_cards_update',
      disposition: undefined,
      profile: undefined,
      uncertain: false,
      progress: undefined,
      mention: undefined,
      result: { title: 'asset_cards_update', output: '校验拒绝' },
      metadata: { ok: false, applied: false },
      hashFn: nativeSourceHash,
    };
    const errRes = { title: 'asset_cards_update', output: 'Error: crash', isError: true };
    expect(isFailedNoEffectOperationSettlement(base)).toBe(true);
    for (const override of [
      { uncertain: true },
      { disposition: { status: 'unknown' } },
      {
        result: errRes,
        metadata: { ok: false, applied: false, nativeChapterSourceMutationUncertain: true },
      },
      { result: errRes, metadata: { ok: false, applied: false, possiblePartialEffect: true } },
    ]) {
      expect(isFailedNoEffectOperationSettlement({ ...base, ...override })).toBe(false);
    }
  });

  it('#P0-1b: background threshold compaction allows live in-process prepared/dispatching tools but rejects missing validator, dead prepared rows, and zombie unknown rows', async () => {
    const projectPath = '/proj/rice-shower';
    const conversationId = '10';
    const { adapter, authority, services, runOp } = createFixture(projectPath);
    const params: Json = { title: '新书名' };
    const overviewProducer = makeProducer(
      projectPath,
      conversationId,
      'overview_update',
      'ov',
      params,
    );
    const prepProducer = makeProducer(
      projectPath,
      conversationId,
      'overview_update',
      'prep',
      params,
    );
    const zombieProducer = makeProducer(
      projectPath,
      conversationId,
      'overview_update',
      'zmb',
      params,
    );
    const operation = overviewProducer.operation;

    await authority.issueTurnAuthorityQueued({
      scope: 'conversation',
      scopeId: conversationId,
      actor: 'author',
      projectPath,
      permissions: ['readonly'],
      revisions: { 'closure.operation-source-validation': 'required' },
    });

    const sourceValidators = new Map<string, () => void | Promise<void>>();
    services.setPreparationSourceValidator(
      createPreparationSourceValidator({
        authority,
        actor: 'author',
        projectPath,
        sourceValidators,
      }),
    );

    const compactionCarrier = {
      conversationId,
      task: '235',
      phase: 'compaction-summary' as const,
      attempt: 1,
      firstKept: '12',
      model: { provider: 'openai', modelId: 'gpt-5' },
    };
    const generationCarrier = {
      conversationId,
      task: '234',
      phase: 'generation' as const,
      attempt: 2,
      model: { provider: 'openai', modelId: 'gpt-5' },
    };
    const expectUnsettled = (p: Promise<unknown>) =>
      expect(p).rejects.toThrow('native-chapter-source-occurrence-unsettled');
    const assertBudget = () =>
      adapter.transactionSync((tx) =>
        assertNativeOperationToolsSettledInTx(tx, [operation], undefined, conversationId),
      );

    await expect(services.assertCompactionSourceCurrent(compactionCarrier)).rejects.toThrow(
      'native-operation-source-validator-unavailable',
    );

    sourceValidators.set(conversationId, () => {
      adapter.transactionSync((tx) => {
        const sessionRows = tx.allSync<{ session_id: string }>(
          'SELECT DISTINCT session_id FROM closure_pi_occurrences',
        );
        if (sessionRows.length === 0) return;
        readNativeChapterSourceReceiptsInTx(tx, {
          operation,
          actor: 'author',
          projectPath,
          sessionIds: sessionRows.map((r) => r.session_id),
          qualifyOccurrence: () => true,
        });
      });
    });

    // 1) Dead-process vs live in-process status='prepared' row.
    const prepSessionId = 'native-operation-tool:10:req-p01:dialogue-leader:overview_update:prep';
    const prepOccKey = `${prepSessionId}:leaf`;
    adapter.transactionSync((tx) =>
      tx.runSync(
        `INSERT INTO closure_pi_occurrences (occurrence_key, tool_id, origin, session_id, params_hash, manifest_revision, status, prepared_at_ms, authority_json)
         VALUES (?, ?, 'native-operation-tool', ?, ?, ?, 'prepared', 100, ?)`,
        prepOccKey,
        prepProducer.toolId,
        prepSessionId,
        prepProducer.paramsHash,
        prepProducer.manifestRevision,
        JSON.stringify({
          actor: 'author',
          projectPath,
          revisions: { [NATIVE_TOOL_PRODUCER_REVISION]: JSON.stringify(prepProducer) },
        }),
      ),
    );
    await expectUnsettled(services.assertCompactionSourceCurrent(compactionCarrier));
    expect(assertBudget).toThrow('native-operation-tool-effect-unknown');

    await trackActiveDispatchingOccurrence(
      prepProducer,
      projectPath,
      prepOccKey,
      nativeSourceHash,
      async () => {
        await expect(
          services.assertCompactionSourceCurrent(compactionCarrier),
        ).resolves.toBeUndefined();
        expect(assertBudget).not.toThrow();
        await expectUnsettled(services.assertNativeSourceCurrent(generationCarrier));
      },
    );
    adapter.transactionSync((tx) =>
      tx.runSync('DELETE FROM closure_pi_occurrences WHERE occurrence_key = ?', prepOccKey),
    );

    // 2) Live in-process status='dispatching' row during executeNativeOperationTool.
    let markEntered!: () => void;
    const entered = new Promise<void>((r) => void (markEntered = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => void (release = r));
    const foregroundRun = runOp(overviewProducer, async () => {
      markEntered();
      await gate;
      return {
        title: 'overview_update',
        output: '无变更',
        metadata: {
          ok: false,
          applied: false,
          reason: 'no_change',
          nativeLeafDisposition: { status: 'failed-no-effect' },
        },
      };
    });
    await entered;
    await expect(
      services.assertCompactionSourceCurrent(compactionCarrier),
    ).resolves.toBeUndefined();
    expect(assertBudget).not.toThrow();
    await expectUnsettled(services.assertNativeSourceCurrent(generationCarrier));
    release();
    await foregroundRun;

    // 3) Zombie status='unknown' row rejects across background compaction, generation, budget, and manual compaction.
    await runOp(zombieProducer, async () => {
      currentNativeToolOccurrence()!.markEffectStarted();
      return { title: 'overview_update', output: 'Error: crash', isError: true };
    });
    await expectUnsettled(services.assertCompactionSourceCurrent(compactionCarrier));
    await expectUnsettled(services.assertNativeSourceCurrent(generationCarrier));
    expect(assertBudget).toThrow('native-operation-tool-effect-unknown');

    await authority.issueTurnAuthorityQueued({
      scope: 'conversation',
      scopeId: conversationId,
      actor: 'author',
      projectPath,
      permissions: ['readonly'],
      revisions: {
        'closure.operation-source-validation': 'required',
        'closure.maintenance-kind': 'manual-compaction',
      },
    });
    await expectUnsettled(services.assertCompactionSourceCurrent(compactionCarrier));
  });
});
