import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PiNativeOperationRootInput } from '@closure/shared-contracts';

const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('electron', () => ({
  app: { isPackaged: false, getPath: () => fixture.home },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const mock = { ...actual, homedir: () => fixture.home };
  return { ...mock, default: mock };
});
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...ref,
      protocol: 'openai-compatible',
    }),
    handleGenerateText: async () => {
      throw new Error('unqualified real model dispatch');
    },
    handleGenerateTextStream: async () => {
      throw new Error('unqualified real model dispatch');
    },
  })),
);
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));

import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { setTaskSlotResolver } from '@closure/desktop-agent';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeSourceHash,
  type NativeToolProducer,
} from '../../main/runtime/piDurable/nativeOperationTool';

const hosts: ClosureDialogueHost[] = [];
const tempDirs: string[] = [];
const model = { keyId: 'wave4-key', modelId: 'wave4-model' };
const roles = {
  extraction: {
    slot: 'extraction' as const,
    maxOutputTokens: 128,
    generation: { responseMode: 'json' as const, temperature: 0 },
  },
};

afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length > 0) {
    const h = hosts.pop()!;
    await h.close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe('Stage 4 Wave 4 runtime fixes (#S4-19 & cross-project isolation)', () => {
  it('skips foreign-project occurrences and genuine CharacterGraph fixed-author-action rows without runBudget, while refusing forged runBudget rows', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 's4-wave4-host-'));
    tempDirs.push(root);
    fixture.home = root;

    const projA = path.join(root, 'rice-shower');
    const projB = path.join(root, 'tokai-teio');
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    setTaskSlotResolver(() => ({ ...model, thinking: 'off' }));
    const capture = captureNativeOperation(
      { projectPath: projA, roles, runPlan: { planId: 'plan-wave4' } },
      () => ({ ceilingTokens: 10_000 }),
    );

    const makeHost = async () => {
      const gateway = createGatewayModels({
        gatewayDispatch: async () => ({
          model: model.modelId,
          text: '{"ok":true}',
          finishReason: 'stop',
          usage: { promptTokens: 2, completionTokens: 2, totalTokens: 4 },
        }),
      });
      gateway.setModelHardLimits(model.keyId, model.modelId, {
        version: 1,
        provenance: 'wave4-fixture',
        contextWindow: 4096,
        maxOutputTokens: 1024,
      });
      const h = await openClosureDialogueHost({
        projectPath: projA,
        actor: 'author',
        gateway,
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 10_000 }) },
      });
      hosts.push(h);
      return h;
    };

    const host = await makeHost();
    const rootInput: PiNativeOperationRootInput = {
      projectPath: projA,
      source: 'decon-operation',
      invocationKey: 'author-action-wave4',
      attempt: 1,
      rootCallKey: 'first-call#1',
      capture,
      role: 'extraction',
      systemPrompt: 'extract system',
      userContent: 'extract content',
      sourceRevisions: { material: 'fp-1' },
    };
    const started = await host.ports.runNativeOperationRoot!(rootInput);
    const targetOp = started.operation;
    expect(
      await host.ports.readNativeOperationSourceReceipts!({
        operation: targetOp,
      }),
    ).toEqual([]);
    await host.close();
    hosts.pop();

    const dbFile = [
      path.join(projA, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      path.join(projA, '.closure', 'runtime', 'pi-durable.sqlite'),
      path.join(root, WORKSPACE_DIRECTORY_NAME, 'runtime', 'pi-durable.sqlite'),
      path.join(root, '.closure', 'runtime', 'pi-durable.sqlite'),
    ].find((candidate) => {
      try {
        const probe = new Database(candidate, { readonly: true, fileMustExist: true });
        probe.close();
        return true;
      } catch {
        return false;
      }
    })!;
    expect(dbFile).toBeTruthy();

    const db = new Database(dbFile);
    try {
      // 1. Seed a genuine CharacterGraph fixed-author-action row (no runBudget, no closure_pi_session_map)
      const cgConvId = '1535';
      const cgReqId = 'character-graph-req-001';
      const cgOp = {
        projectPath: projA,
        sessionId: `character-graph:${cgConvId}`,
        originalRequestId: cgReqId,
      };
      const cgProducer: NativeToolProducer = {
        version: 1,
        operation: cgOp,
        role: 'character-graph',
        conversationId: cgConvId,
        requestId: cgReqId,
        invocationKey: 'fixed-author-action',
        toolId: 'character_graph_apply',
        paramsHash: nativeSourceHash({ edge: 'rice-bourbon' }),
        manifestRevision: 'cg-v1',
        toolOccurrence: {
          kind: 'live-tool',
          sourceMessageId: 'cg@1',
          callId: 'cg-call-1',
          callIndex: 0,
          toolName: 'character_graph_apply',
        },
        lineage: [cgOp],
        params: { edge: 'rice-bourbon' },
      };

      const cgPayloadHash = nativeSourceHash({ requestId: cgReqId });
      db.prepare(
        'INSERT INTO closure_pi_bindings (conversation_id, request_id, payload_hash, binding_json, created_at_ms) VALUES (?, ?, ?, ?, ?)',
      ).run(
        cgConvId,
        cgReqId,
        cgPayloadHash,
        JSON.stringify({
          conversationId: cgConvId,
          requestId: cgReqId,
          payloadHash: cgPayloadHash,
          authority: {
            actor: 'author',
            projectPath: projA,
            role: 'character-graph',
            permissions: ['discussion'],
            revisions: {},
          },
          createdAtMs: Date.now(),
        }),
        Date.now(),
      );

      db.prepare(
        `INSERT INTO closure_pi_occurrences
           (occurrence_key, tool_id, origin, session_id, params_hash, manifest_revision, status, prepared_at_ms, authority_json, result_json)
         VALUES (?, ?, 'native-operation-tool', ?, ?, ?, 'confirmed', ?, ?, ?)`,
      ).run(
        `cg-occ-1:leaf`,
        cgProducer.toolId,
        cgOp.sessionId,
        cgProducer.paramsHash,
        cgProducer.manifestRevision,
        Date.now(),
        JSON.stringify({
          actor: 'author',
          projectPath: projA,
          revisions: { [NATIVE_TOOL_PRODUCER_REVISION]: JSON.stringify(cgProducer) },
        }),
        JSON.stringify({ ok: true }),
      );

      // 2. Seed a foreign-project occurrence row (projectPath = projB) in the same DB
      const foreignOp = {
        projectPath: projB,
        sessionId: 'sess-teio',
        originalRequestId: 'req-teio-1',
      };
      const foreignProducer: NativeToolProducer = {
        ...cgProducer,
        operation: foreignOp,
        role: 'dialogue-leader',
        conversationId: '2001',
        requestId: 'req-teio-1',
        invocationKey: 'turn:2001:req-teio-1:call-1',
        lineage: [foreignOp],
      };
      db.prepare(
        `INSERT INTO closure_pi_occurrences
           (occurrence_key, tool_id, origin, session_id, params_hash, manifest_revision, status, prepared_at_ms, authority_json, result_json)
         VALUES (?, ?, 'native-operation-tool', ?, ?, ?, 'confirmed', ?, ?, ?)`,
      ).run(
        `foreign-occ-1:leaf`,
        foreignProducer.toolId,
        foreignOp.sessionId,
        foreignProducer.paramsHash,
        foreignProducer.manifestRevision,
        Date.now(),
        JSON.stringify({
          actor: 'author',
          projectPath: projB,
          revisions: { [NATIVE_TOOL_PRODUCER_REVISION]: JSON.stringify(foreignProducer) },
        }),
        JSON.stringify({ ok: true }),
      );
    } finally {
      db.close();
    }

    // Reopen host on projA and verify readNativeOperationSourceReceipts succeeds cleanly!
    const reopened = await makeHost();
    const receipts = await reopened.ports.readNativeOperationSourceReceipts!({
      operation: targetOp,
    });
    expect(receipts).toEqual([]);

    // Tamper proof: if the CharacterGraph binding is forged to carry a `runBudget` (impersonating an AI run
    // while missing closure_pi_session_map), exactOperationBindingInTx MUST still refuse!
    await reopened.close();
    hosts.pop();
    const dbTamper = new Database(dbFile);
    try {
      dbTamper
        .prepare('UPDATE closure_pi_bindings SET binding_json = ? WHERE conversation_id = ?')
        .run(
          JSON.stringify({
            authority: {
              actor: 'author',
              projectPath: projA,
              role: 'character-graph',
              revisions: {},
            },
            runBudget: { ceilingTokens: 1000 },
          }),
          '1535',
        );
    } finally {
      dbTamper.close();
    }

    const reopenedTampered = await makeHost();
    await expect(
      reopenedTampered.ports.readNativeOperationSourceReceipts!({
        operation: targetOp,
      }),
    ).rejects.toThrow(
      /native-operation-map-unavailable-or-ambiguous|native-operation-reference-invalid/,
    );
  });
});
