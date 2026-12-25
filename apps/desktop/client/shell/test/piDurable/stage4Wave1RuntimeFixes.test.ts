import { afterEach, describe, expect, it } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Json } from '@closure/shared-contracts';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { OwnerFence } from '@closure/pi-runtime-host/runtime/piDurable/ownerFence';
import '../../main/atlas/agentOperationRecords';
import {
  currentNativeToolOccurrence,
  executeNativeOperationTool,
  nativeSourceHash,
  type NativeToolProducer,
} from '../../main/runtime/piDurable/nativeOperationTool';
import {
  readNativeChapterSourceReceiptsInTx,
  type NativeChapterSourceOccurrenceRow,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { readDirectoryRecursive } from '@closure/shell-core/ipc/projectIpcHelpers';

const opened: BetterSqliteAdapter[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createDurableFixture() {
  const adapter = BetterSqliteAdapter.open(':memory:');
  opened.push(adapter);
  adapter.transactionSync((tx) => {
    applyClosurePiHostSchema(tx, 0);
  });
  const authority = new ClosurePiAuthority(adapter, {
    defaultActor: 'author',
    defaultProjectPath: '/proj/rice-shower',
  });
  const services = new PiGatewayServices(adapter, {
    authority,
    actor: 'author',
    projectPath: '/proj/rice-shower',
  });
  return { adapter, authority, services };
}

function makeProducer(
  callId: string,
  params: Json = { genre_tags: ['魔法少女'] },
): NativeToolProducer {
  const operation = {
    projectPath: '/proj/rice-shower',
    sessionId: 'sess-rice',
    originalRequestId: 'req-001',
  };
  return {
    version: 1,
    operation,
    role: 'dialogue-leader',
    conversationId: '1',
    requestId: 'req-001',
    invocationKey: `turn:1:req-001:${callId}`,
    toolId: 'genre_contract_update',
    paramsHash: nativeSourceHash(params),
    manifestRevision: 'manifest-v1',
    toolOccurrence: {
      kind: 'live-tool',
      sourceMessageId: 'pi@10',
      callId,
      callIndex: 0,
      toolName: 'genre_contract_update',
    },
    lineage: [operation],
    params,
  };
}

describe('Stage 4 Wave 1 runtime fixes (#S4-10b, #S4-6b, #S4-1)', () => {
  it('#S4-10b: settles pre-effect error-as-data tool return as failed-no-effect so subsequent turns do not hit native-chapter-source-occurrence-unsettled', async () => {
    const { adapter, authority, services } = createDurableFixture();
    const producer = makeProducer('call-scope-denied');

    const res = await executeNativeOperationTool({
      adapter,
      authority,
      services,
      actor: 'author',
      projectPath: '/proj/rice-shower',
      producer,
      params: producer.params,
      qualify: () => {},
      execute: async () => ({
        title: 'genre_contract_update',
        output: 'Error: policy-denied: workbench-scope-exceeded',
        isError: true,
      }),
    });

    expect(res.isError).toBe(true);

    const rows = adapter.transactionSync((tx) =>
      tx.allSync<NativeChapterSourceOccurrenceRow>(
        'SELECT occurrence_key, tool_id, origin, session_id, params_hash, manifest_revision, status, authority_json, evidence_json, result_json FROM closure_pi_occurrences',
      ),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('failed-no-effect');

    // Subsequent step reading chapter source receipts must NOT throw unsettled
    const receipts = adapter.transactionSync((tx) =>
      readNativeChapterSourceReceiptsInTx(tx, {
        operation: producer.operation,
        actor: 'author',
        projectPath: '/proj/rice-shower',
        sessionIds: [rows[0].session_id],
        qualifyOccurrence: () => true,
      }),
    );
    expect(receipts).toEqual([]);
  });

  it('#S4-10b safety: preserves status=unknown when markEffectStarted was called before error-as-data return', async () => {
    const { adapter, authority, services } = createDurableFixture();
    const producer = makeProducer('call-uncertain');

    await executeNativeOperationTool({
      adapter,
      authority,
      services,
      actor: 'author',
      projectPath: '/proj/rice-shower',
      producer,
      params: producer.params,
      qualify: () => {},
      execute: async () => {
        currentNativeToolOccurrence()!.markEffectStarted();
        return {
          title: 'genre_contract_update',
          output: 'Error: partial failure after effect started',
          isError: true,
        };
      },
    });

    const row = adapter.transactionSync((tx) =>
      tx.getSync<{ status: string }>('SELECT status FROM closure_pi_occurrences'),
    );
    expect(row?.status).toBe('unknown');
  });

  it('#S4-6b: OwnerFence.renewQueued serializes cleanly behind an active queued transaction without SqliteQueueBusyError', async () => {
    const { adapter } = createDurableFixture();
    let currentNow = 1_000;
    const owner = OwnerFence.acquire(adapter, {
      ownerId: 'desktop-main:/proj/rice-shower',
      leaseDurationMs: 30_000,
      now: () => currentNow,
    });

    currentNow = 5_000;
    const firstTx = adapter.transactionSyncQueued((tx) => {
      tx.getSync('SELECT 1');
      return 'first-done';
    });
    const concurrentRenew = owner.renewQueued(adapter);

    const [firstResult] = await Promise.all([firstTx, concurrentRenew]);
    expect(firstResult).toBe('first-done');

    const leaseRow = adapter.transactionSync((tx) =>
      tx.getSync<{ lease_expires_at_ms: number }>(
        'SELECT lease_expires_at_ms FROM closure_pi_owner WHERE singleton = 1',
      ),
    );
    expect(leaseRow?.lease_expires_at_ms).toBe(35_000);
  });

  it('#S4-1: readDirectoryRecursive hides internal .pre-nwm-* backup files while keeping project files', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'closure-tree-test-'));
    tempDirs.push(dir);
    writeFileSync(path.join(dir, 'project.yaml'), 'title: test\n', 'utf8');
    writeFileSync(path.join(dir, 'project.yaml.pre-nwm-1794145000'), 'backup: true\n', 'utf8');
    mkdirSync(path.join(dir, 'chapters'));
    writeFileSync(path.join(dir, 'chapters', 'ch-01.md'), '# 第一章\n', 'utf8');

    const tree = readDirectoryRecursive(dir, dir, 3);
    const names = tree.map((e) => e.name);
    expect(names).toEqual(['chapters', 'project.yaml']);
    expect(tree.find((e) => e.name === 'chapters')?.children?.map((c) => c.name)).toEqual([
      'ch-01.md',
    ]);
  });

  it('#S4-15b: concurrent chapter-source tools in the same turn serialize via FIFO queue without unsettled collision', async () => {
    const { adapter, authority, services } = createDurableFixture();
    const sha0 = '0'.repeat(64);
    const sha1 = '1'.repeat(64);
    const sha2 = '2'.repeat(64);

    const makeTypedProducer = (
      toolId: string,
      callId: string,
      callIndex: number,
    ): NativeToolProducer => {
      const params: Json = { step: callId };
      const operation = {
        projectPath: '/proj/rice-shower',
        sessionId: 'sess-rice',
        originalRequestId: 'req-parallel',
      };
      return {
        version: 1,
        operation,
        role: 'dialogue-leader',
        conversationId: '1',
        requestId: 'req-parallel',
        invocationKey: `turn:1:req-parallel:${callId}`,
        toolId,
        paramsHash: nativeSourceHash(params),
        manifestRevision: 'manifest-v1',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'pi@20',
          callId,
          callIndex,
          toolName: toolId,
        },
        lineage: [operation],
        params,
      };
    };

    // Note: tool2 ('asset_cards_update') sorts alphabetically BEFORE tool1 ('scene_graph_update'),
    // verifying both FIFO serialization AND monotonic prepared_at_ms receipt ordering!
    const p1 = makeTypedProducer('scene_graph_update', 'call-1', 0);
    const p2 = makeTypedProducer('asset_cards_update', 'call-2', 1);
    const sessionIds = [
      `native-operation-tool:1:req-parallel:dialogue-leader:scene_graph_update:turn:1:req-parallel:call-1`,
      `native-operation-tool:1:req-parallel:dialogue-leader:asset_cards_update:turn:1:req-parallel:call-2`,
    ];

    const validateSource = () => {
      adapter.transactionSync((tx) => {
        readNativeChapterSourceReceiptsInTx(tx, {
          operation: p1.operation,
          actor: 'author',
          projectPath: '/proj/rice-shower',
          sessionIds,
          qualifyOccurrence: () => true,
        });
      });
    };

    const runMutation = async (
      producer: NativeToolProducer,
      field: string,
      beforeSha: string,
      afterSha: string,
    ) => {
      const mutation = {
        version: 1 as const,
        targets: [
          {
            kind: 'creative-field' as const,
            field,
            before: { fieldVersion: 0, valueSha256: beforeSha, locked: false, present: true },
            after: { fieldVersion: 1, valueSha256: afterSha, locked: false, present: true },
          },
        ],
      };
      return executeNativeOperationTool({
        adapter,
        authority,
        services,
        actor: 'author',
        projectPath: '/proj/rice-shower',
        producer,
        params: producer.params,
        validateSource,
        qualify: () => {},
        execute: async (ctx) => {
          const occ = currentNativeToolOccurrence()!;
          await new Promise((r) => setTimeout(r, 8));
          occ.markEffectStarted();
          await occ.recordSourceMutation(mutation);
          const evidence = {
            kind: 'native-chapter-source-mutation',
            version: 1,
            operation: producer.operation,
            occurrenceKey: ctx.occurrenceKey,
            toolId: producer.toolId,
            paramsHash: producer.paramsHash,
            manifestRevision: producer.manifestRevision,
            mutation,
          };
          return {
            title: producer.toolId,
            output: 'ok',
            metadata: {
              ok: true,
              applied: true,
              nativeChapterSourceMutation: mutation,
              nativeLeafDisposition: { status: 'confirmed', evidence },
            },
          };
        },
      });
    };

    const [r1, r2] = await Promise.all([
      runMutation(p1, 'scene_graph', sha0, sha1),
      runMutation(p2, 'asset_cards', sha1, sha2),
    ]);

    expect(r1.output).toBe('ok');
    expect(r2.output).toBe('ok');

    const receipts = adapter.transactionSync((tx) =>
      readNativeChapterSourceReceiptsInTx(tx, {
        operation: p1.operation,
        actor: 'author',
        projectPath: '/proj/rice-shower',
        sessionIds,
        qualifyOccurrence: () => true,
      }),
    );
    expect(receipts.map((r) => r.toolId)).toEqual(['scene_graph_update', 'asset_cards_update']);
  });

  it('#S4-15a: pre-write projection refusal or no_change settles as failed-no-effect without poisoning subsequent source reads', async () => {
    const { adapter, authority, services } = createDurableFixture();
    const producer = makeProducer('call-noop');

    await executeNativeOperationTool({
      adapter,
      authority,
      services,
      actor: 'author',
      projectPath: '/proj/rice-shower',
      producer,
      params: producer.params,
      qualify: () => {},
      execute: async () => ({
        title: 'genre_contract_update',
        output: '无变化（空操作），未落盘。',
        metadata: { ok: true, applied: false, reason: 'no_change' },
      }),
    });

    const row = adapter.transactionSync((tx) =>
      tx.getSync<{ status: string; session_id: string }>(
        'SELECT status, session_id FROM closure_pi_occurrences',
      ),
    );
    expect(row?.status).toBe('failed-no-effect');

    const receipts = adapter.transactionSync((tx) =>
      readNativeChapterSourceReceiptsInTx(tx, {
        operation: producer.operation,
        actor: 'author',
        projectPath: '/proj/rice-shower',
        sessionIds: [row!.session_id],
        qualifyOccurrence: () => true,
      }),
    );
    expect(receipts).toEqual([]);
  });

  it('#S4-16a: coerceToolArgumentsByJsonSchema unwraps LLM-stringified arrays/objects while preserving true string fields, including through GatewayModels', async () => {
    const { coerceToolArgumentsByJsonSchema } = await import(
      '@closure/shared-contracts/agent-tools'
    );
    const { createGatewayModels } = await import('@closure/pi-runtime-host/runtime/piDurable/modelsGateway');

    const schema = {
      type: 'object',
      $defs: {
        cardDef: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            rawJsonNote: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
          },
        },
      },
      properties: {
        actions: {
          type: 'array',
          items: {
            anyOf: [
              {
                type: 'object',
                properties: {
                  op: { const: 'add_card' },
                  card: { $ref: '#/$defs/cardDef' },
                },
              },
            ],
          },
        },
        note: { type: 'string' },
      },
    };

    const stringifiedArgs: Record<string, unknown> = {
      actions: JSON.stringify([
        {
          op: 'add_card',
          card: JSON.stringify({
            name: '米浴',
            rawJsonNote: '["keep-string-1"]',
            tags: JSON.stringify(['主角', '魔法少女']),
          }),
        },
      ]),
      note: '{"mustRemainString":true}',
    };

    const coerced = coerceToolArgumentsByJsonSchema(stringifiedArgs, schema);
    expect(Array.isArray(coerced.actions)).toBe(true);
    const first = (coerced.actions as Array<Record<string, unknown>>)[0]!;
    expect(first.op).toBe('add_card');
    const card = first.card as Record<string, unknown>;
    expect(card.name).toBe('米浴');
    expect(card.rawJsonNote).toBe('["keep-string-1"]');
    expect(card.tags).toEqual(['主角', '魔法少女']);
    expect(coerced.note).toBe('{"mustRemainString":true}');

    const gw = createGatewayModels({
      gatewayDispatch: async ({ native }) => {
        native.onMessage?.({
          role: 'assistant',
          api: 'openai-completions',
          provider: 'key_001',
          model: 'auto/deepseek-v4.1-flash',
          content: [
            {
              type: 'toolCall',
              id: 'tc-8cards',
              name: 'asset_cards_update',
              arguments: {
                actions: JSON.stringify([
                  { op: 'add_card', card: { name: '米浴', tags: ['主角'] } },
                ]),
              },
            },
          ],
          usage: {
            input: 10,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 30,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: Date.now(),
        });
        return {
          model: 'auto/deepseek-v4.1-flash',
          text: '',
          finishReason: 'tool_use',
          usage: { promptTokens: 10, completionTokens: 20, totalTokens: 30 },
        };
      },
    });
    gw.ensureModel({
      keyId: 'key_001',
      modelId: 'auto/deepseek-v4.1-flash',
      protocol: 'openai-compatible',
    });
    const model = gw.models.getModel('key_001', 'auto/deepseek-v4.1-flash')!;
    const stream = gw.models.stream(
      model,
      {
        messages: [
          {
            role: 'system',
            content: '',
            toolsAdded: [
              {
                name: 'asset_cards_update',
                description: 'update cards',
                parameters: schema as never,
              },
            ],
            timestamp: 0,
          } as never,
          {
            role: 'user',
            content: '写入8张设定卡',
            timestamp: 1,
          } as never,
        ],
      },
      undefined,
    );
    const events = [];
    for await (const ev of stream) events.push(ev);
    const done = events.find((e) => e.type === 'done');
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      const tc = done.message.content.find((b: { type: string }) => b.type === 'toolCall');
      expect(tc?.type).toBe('toolCall');
      if (tc?.type === 'toolCall') {
        expect(Array.isArray(tc.arguments.actions)).toBe(true);
      }
    }
  });

  it('#S4-16b: registerToolManifestQueued upgrades settled tool manifest revisions across app versions while still rejecting in-flight revision conflicts', async () => {
    const { assertNativeOperationToolsSettledInTx } = await import(
      '../../main/runtime/piDurable/nativeOperationTool'
    );
    const { adapter, authority, services } = createDurableFixture();

    const pV1: NativeToolProducer = {
      ...makeProducer('call-v1'),
      toolId: 'asset_cards_update',
      manifestRevision: 'manifest-v1',
    };
    await executeNativeOperationTool({
      adapter,
      authority,
      services,
      actor: 'author',
      projectPath: '/proj/rice-shower',
      producer: pV1,
      params: pV1.params,
      qualify: () => {},
      execute: async () => ({
        title: 'asset_cards_update',
        output: 'Error: empty actions',
        isError: true,
        metadata: { ok: false },
      }),
    });

    // App upgrades description/schema -> manifest-v2 after v1 occurrence settled:
    const pV2: NativeToolProducer = {
      ...makeProducer('call-v2'),
      toolId: 'asset_cards_update',
      manifestRevision: 'manifest-v2',
    };
    await executeNativeOperationTool({
      adapter,
      authority,
      services,
      actor: 'author',
      projectPath: '/proj/rice-shower',
      producer: pV2,
      params: pV2.params,
      qualify: () => {},
      execute: async () => ({
        title: 'asset_cards_update',
        output: 'Error: empty actions v2',
        isError: true,
        metadata: { ok: false },
      }),
    });

    adapter.transactionSync((tx) => {
      assertNativeOperationToolsSettledInTx(tx, [pV1.operation]);
      const manifest = tx.getSync<{ revision: string }>(
        'SELECT revision FROM closure_pi_tool_manifest WHERE tool_id = ?',
        'asset_cards_update',
      );
      expect(manifest?.revision).toBe('manifest-v2');
    });

    // Now simulate an in-flight ('dispatching') occurrence on manifest-v2 and verify manifest-v3 conflicts:
    adapter.transactionSync((tx) => {
      tx.runSync(
        `INSERT INTO closure_pi_occurrences
         (occurrence_key, tool_id, origin, session_id, params_hash, manifest_revision, status, prepared_at_ms, authority_json)
         VALUES ('occ-inflight', 'asset_cards_update', 'native-operation-tool', 'sess-inflight', ?, 'manifest-v2', 'dispatching', 100, '{}')`,
        '0'.repeat(64),
      );
    });
    await expect(
      authority.registerToolManifestQueued(
        { toolId: 'asset_cards_update', revision: 'manifest-v3' },
        () => {},
      ),
    ).rejects.toThrow('native-operation-tool-manifest-conflict');
  });
});
