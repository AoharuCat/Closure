import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Json } from '@closure/shared-contracts';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import { readNativeChapterSourceReceiptsInTx } from '../../main/runtime/nativeChapterSourceReceipt';
import {
  currentNativeToolOccurrence,
  executeNativeOperationTool,
  nativeSourceHash,
  nativeToolSessionId,
  type NativeToolProducer,
} from '../../main/runtime/piDurable/nativeOperationTool';
import { SHELL_EFFECT_EVIDENCE_ADAPTER } from '@closure/desktop-agent';
import { dismissStaleFieldsHandler } from '../../main/ipc/toolHandlers/projectHandlers';
import { buildNativeProjectWriteResponse } from '../../main/ipc/toolHandlers/nativeProjectDocumentReceipt';

describe('native idempotent no-op occurrence settlement for chapter source tools', () => {
  let root: string;
  let projectDir: string;
  let adapter: BetterSqliteAdapter;
  let authority: ClosurePiAuthority;
  let services: PiGatewayServices;

  const makeProducer = (
    invocationKey: string,
    params: Json,
    toolId = 'dismiss_stale_fields',
  ): NativeToolProducer => {
    const operation = {
      projectPath: projectDir,
      sessionId: 'sess-noop',
      originalRequestId: 'req-noop-1',
    };
    return {
      version: 1,
      operation,
      role: 'director',
      conversationId: '201',
      requestId: operation.originalRequestId,
      invocationKey,
      toolId,
      paramsHash: nativeSourceHash(params),
      manifestRevision: 'manifest-noop-v1',
      lineage: [operation],
      params,
    };
  };

  const readOccurrenceStatus = (producer: NativeToolProducer) =>
    adapter.transactionSync((tx) =>
      tx.getSync<{ status: string }>(
        'SELECT status FROM closure_pi_occurrences WHERE occurrence_key=?',
        `${nativeToolSessionId(producer)}:leaf`,
      ),
    )?.status;

  const readReceipts = (producer: NativeToolProducer) =>
    adapter.transactionSync((tx) =>
      readNativeChapterSourceReceiptsInTx(tx, {
        operation: producer.operation,
        actor: 'author',
        projectPath: projectDir,
        sessionIds: [nativeToolSessionId(producer)],
        qualifyOccurrence: () => true,
      }),
    );

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'closure-noop-settle-'));
    projectDir = path.join(root, 'book');
    allowPath(projectDir);
    const doc = createEmptyProjectDocument('Idempotent No-Op Book');
    doc.field_metadata = {
      creative_brief: { version: 1, source: 'user', locked: true, stale: true, dependsOn: [] },
    };
    saveProject(projectDir, doc);

    adapter = BetterSqliteAdapter.open(':memory:');
    adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 0));
    authority = new ClosurePiAuthority(adapter, {
      defaultActor: 'author',
      defaultProjectPath: projectDir,
    });
    services = new PiGatewayServices(adapter, {
      authority,
      actor: 'author',
      projectPath: projectDir,
    });
  });

  afterEach(async () => {
    await adapter.close();
    revokePath(projectDir);
    rmSync(root, { recursive: true, force: true });
  });

  it('settles dismiss_stale_fields idempotent no-ops (no_stale_fields & all_fields_locked) even when gateway dispatch overwrites nativeLeafDisposition to unknown', async () => {
    for (const [invocationKey, fields, expectedReason] of [
      ['dismiss-no-stale', ['world_setting'], 'no_stale_fields'],
      ['dismiss-all-locked', ['creative_brief'], 'all_fields_locked'],
    ] as const) {
      const params = { fields: [...fields] };
      const producer = makeProducer(invocationKey, params);
      await executeNativeOperationTool({
        adapter,
        authority,
        services,
        actor: 'author',
        projectPath: projectDir,
        producer,
        params,
        qualify: () => undefined,
        execute: async () => {
          const raw = await dismissStaleFieldsHandler({
            params,
            projectDir,
            sessionId: producer.operation.sessionId,
            abort: new AbortController().signal,
          });
          expect(raw.metadata).toMatchObject({
            ok: true,
            applied: false,
            reason: expectedReason,
            nativeLeafDisposition: { status: 'failed-no-effect' },
          });
          expect(raw.effectEvidence).toMatchObject({
            applied: false,
            noEffect: true,
            adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
          });
          // Simulate agent gateway dispatch overwriting disposition to { status: 'unknown' }
          // when ok === true and no mutation receipt was emitted.
          return {
            ...raw,
            metadata: {
              ...raw.metadata,
              nativeLeafDisposition: { status: 'unknown' },
            },
          };
        },
      });

      expect(readOccurrenceStatus(producer)).toBe('failed-no-effect');
      expect(readReceipts(producer)).toEqual([]);
    }
  });

  it('stays fail-closed (unknown + model-admission block) when writer started, partial effect is possible, adapter is untrusted, or applied is true without mutation', async () => {
    const cases: Array<{
      key: string;
      execute: () => Promise<ReturnType<typeof buildNativeProjectWriteResponse>>;
    }> = [
      {
        key: 'writer-started',
        execute: async () => {
          currentNativeToolOccurrence()?.markEffectStarted();
          return buildNativeProjectWriteResponse({
            toolId: 'dismiss_stale_fields',
            output: 'noop after writer started',
            ok: true,
            applied: false,
            noOpReason: 'no_stale_fields',
          });
        },
      },
      {
        key: 'uncertain-partial',
        execute: async () =>
          buildNativeProjectWriteResponse({
            toolId: 'dismiss_stale_fields',
            output: 'uncertain partial failure',
            ok: false,
            applied: false,
            writerStarted: true,
          }),
      },
      {
        key: 'untrusted-adapter',
        execute: async () => ({
          ...buildNativeProjectWriteResponse({
            toolId: 'dismiss_stale_fields',
            output: 'forged adapter noop',
            ok: true,
            applied: false,
            noOpReason: 'no_stale_fields',
          }),
          effectEvidence: {
            applied: false,
            noEffect: true,
            adapter: 'untrusted-external-adapter',
            verifiedBy: 'dismiss_stale_fields',
            reason: 'no_stale_fields',
          },
          metadata: {
            ok: true,
            applied: false,
            nativeLeafDisposition: { status: 'unknown' },
          },
        }),
      },
      {
        key: 'applied-without-mutation',
        execute: async () => ({
          title: 'dismiss_stale_fields',
          output: 'claimed applied without receipt',
          metadata: {
            ok: true,
            applied: true,
            nativeLeafDisposition: { status: 'unknown' },
          },
          effectEvidence: {
            applied: true,
            adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
            verifiedBy: 'dismiss_stale_fields',
          },
        }),
      },
    ];

    for (const tc of cases) {
      const params = { fields: ['world_setting'] };
      const producer = makeProducer(tc.key, params);
      await executeNativeOperationTool({
        adapter,
        authority,
        services,
        actor: 'author',
        projectPath: projectDir,
        producer,
        params,
        qualify: () => undefined,
        execute: tc.execute,
      });
      expect(readOccurrenceStatus(producer)).toBe('unknown');
      expect(() => readReceipts(producer)).toThrow('native-chapter-source-occurrence-unsettled');
    }
  });
});
