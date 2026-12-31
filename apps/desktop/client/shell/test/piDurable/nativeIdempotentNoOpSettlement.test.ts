import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { Json } from '@closure/shared-contracts';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
  readNativeChapterSourceReceiptsInTx,
} from '../../main/runtime/nativeChapterSourceReceipt';
import {
  assertNativeOperationToolsSettledInTx,
  currentNativeToolOccurrence,
  currentNativeToolSourceGuard,
  executeNativeOperationTool,
  nativeSourceHash,
  nativeToolSessionId,
  type NativeToolProducer,
} from '../../main/runtime/piDurable/nativeOperationTool';
import {
  __clearGatewayServicesForTest,
  executeGrantedTool,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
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
    __clearGatewayServicesForTest();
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

  const installTestGateway = (adapters: readonly string[]) => {
    __clearGatewayServicesForTest();
    installGatewayServices({
      gatewayMode: 'enforce',
      durableMode: 'record',
      applicationEvidenceAdapters: adapters,
      beginInvocation: async () => ({ status: 'started', invocationId: 'unused-native-mr1' }),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
    });
  };

  const dispatchDismiss = (
    nativeOccurrence: Parameters<Parameters<typeof executeNativeOperationTool>[0]['execute']>[0],
    params: Record<string, unknown>,
    impl: (
      execParams: Record<string, unknown>,
      toolCtx: { sessionId: string; abort: AbortSignal },
    ) => Promise<ReturnType<typeof buildNativeProjectWriteResponse>>,
  ) =>
    executeGrantedTool({
      tool: {
        id: 'dismiss_stale_fields',
        description: 'dismiss stale fields',
        parameters: z.object({}).passthrough(),
        execute: async (execParams, toolCtx) =>
          impl(execParams as Record<string, unknown>, toolCtx),
      },
      toolId: 'dismiss_stale_fields',
      params,
      ctx: {
        projectPath: projectDir,
        sessionId: nativeOccurrence.operation.sessionId,
        abort: new AbortController().signal,
        nativeOccurrence,
      },
      origin: 'model',
      occurrenceKey: nativeOccurrence.occurrenceKey,
    });

  it('end-to-end Pi tool bridge: dispatch.ts signs failed-no-effect evidence that survives effectEvidence stripping and allows subsequent write_chapter admission', async () => {
    installTestGateway([SHELL_EFFECT_EVIDENCE_ADAPTER]);

    const settledSessionIds: string[] = [];
    const baseOperation = makeProducer('dismiss-seed', { fields: ['world_setting'] }).operation;
    const validator = await createNativeChapterSourceValidator({
      projectPath: projectDir,
      basis: {
        version: 1,
        project: readNativeChapterProjectDocument(projectDir),
        style: { state: 'absent' },
        world: { state: 'absent' },
        priorChapters: [],
      },
      readReceipts: async ({ operation }) =>
        adapter.transactionSync((tx) =>
          readNativeChapterSourceReceiptsInTx(tx, {
            operation,
            actor: 'author',
            projectPath: projectDir,
            sessionIds: settledSessionIds,
            qualifyOccurrence: (row) => {
              const guard = currentNativeToolSourceGuard();
              return !(
                guard !== undefined &&
                row.occurrence_key === guard.occurrenceKey &&
                row.status === 'dispatching' &&
                row.evidence_json === null
              );
            },
          }),
        ),
    });
    validator.bindOperation(baseOperation);

    for (const [invocationKey, fields, expectedReason] of [
      ['bridge-no-stale', ['world_setting'], 'no_stale_fields'],
      ['bridge-all-locked', ['creative_brief'], 'all_fields_locked'],
    ] as const) {
      const params = { fields: [...fields] };
      const producer = makeProducer(invocationKey, params);
      settledSessionIds.push(nativeToolSessionId(producer));

      await executeNativeOperationTool({
        adapter,
        authority,
        services,
        actor: 'author',
        projectPath: projectDir,
        producer,
        params,
        validateSource: validator.validateSource,
        qualify: () => undefined,
        execute: async (nativeOccurrence) => {
          const dispatched = await dispatchDismiss(
            nativeOccurrence,
            params,
            (execParams, toolCtx) =>
              dismissStaleFieldsHandler({
                params: execParams,
                projectDir,
                sessionId: toolCtx.sessionId,
                abort: toolCtx.abort,
              }),
          );
          expect(dispatched.metadata).toMatchObject({
            ok: true,
            applied: false,
            reason: expectedReason,
            nativeLeafDisposition: {
              status: 'failed-no-effect',
              evidence: {
                kind: 'native-tool-no-effect',
                operation: nativeOccurrence.operation,
                occurrenceKey: nativeOccurrence.occurrenceKey,
                toolId: 'dismiss_stale_fields',
                paramsHash: nativeOccurrence.paramsHash,
                manifestRevision: nativeOccurrence.manifestRevision,
              },
            },
          });
          // Simulate Pi tool bridge (postProcessNativeToolDispatch) stripping `effectEvidence`.
          return { output: dispatched.output, isError: false, metadata: dispatched.metadata };
        },
      });

      expect(readOccurrenceStatus(producer)).toBe('failed-no-effect');
      expect(readReceipts(producer)).toEqual([]);
    }

    // Same-session follow-up `write_chapter` preflight admission and source validation pass cleanly.
    expect(() =>
      adapter.transactionSync((tx) => {
        assertNativeOperationToolsSettledInTx(tx, [baseOperation]);
      }),
    ).not.toThrow();
    await expect(validator.validateSource()).resolves.toBeUndefined();
  });

  it('rejects forged unsigned/mismatched nativeLeafDisposition, live markEffectStarted, and unregistered adapter through the stripped Pi bridge as unknown', async () => {
    const params = { fields: ['world_setting'] };
    const forgedCases: Array<{
      key: string;
      execute: (
        nativeOccurrence: Parameters<
          Parameters<typeof executeNativeOperationTool>[0]['execute']
        >[0],
      ) => Promise<{ output: string; isError: boolean; metadata?: Record<string, unknown> }>;
    }> = [
      {
        key: 'forged-unsigned-no-evidence',
        execute: async () => ({
          output: 'forged noop without signed evidence',
          isError: false,
          metadata: {
            ok: true,
            applied: false,
            reason: 'no_stale_fields',
            nativeLeafDisposition: { status: 'failed-no-effect' },
          },
        }),
      },
      {
        key: 'forged-wrong-tool-evidence',
        execute: async (nativeOccurrence) => ({
          output: 'forged mismatched evidence',
          isError: false,
          metadata: {
            ok: true,
            applied: false,
            reason: 'no_stale_fields',
            nativeLeafDisposition: {
              status: 'failed-no-effect',
              evidence: {
                kind: 'native-tool-no-effect',
                operation: nativeOccurrence.operation,
                occurrenceKey: nativeOccurrence.occurrenceKey,
                toolId: 'forged_other_tool',
                paramsHash: nativeOccurrence.paramsHash,
                manifestRevision: nativeOccurrence.manifestRevision,
              },
            },
          },
        }),
      },
      {
        key: 'forged-malformed-evidence',
        execute: async () => ({
          output: 'forged malformed evidence',
          isError: false,
          metadata: {
            ok: true,
            applied: false,
            reason: 'no_stale_fields',
            nativeLeafDisposition: {
              status: 'failed-no-effect',
              evidence: { kind: 'native-tool-no-effect', toolId: 'dismiss_stale_fields' },
            },
          },
        }),
      },
      {
        key: 'live-markEffectStarted-through-dispatch-bridge',
        execute: async (nativeOccurrence) => {
          installTestGateway([SHELL_EFFECT_EVIDENCE_ADAPTER]);
          const dispatched = await dispatchDismiss(nativeOccurrence, params, async () => {
            currentNativeToolOccurrence()?.markEffectStarted();
            return buildNativeProjectWriteResponse({
              toolId: 'dismiss_stale_fields',
              output: 'noop after writer started',
              ok: true,
              applied: false,
              noOpReason: 'no_stale_fields',
            });
          });
          expect(dispatched.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });
          return { output: dispatched.output, isError: false, metadata: dispatched.metadata };
        },
      },
      {
        key: 'unregistered-adapter-through-dispatch-bridge',
        execute: async (nativeOccurrence) => {
          installTestGateway([]);
          const dispatched = await dispatchDismiss(
            nativeOccurrence,
            params,
            (execParams, toolCtx) =>
              dismissStaleFieldsHandler({
                params: execParams,
                projectDir,
                sessionId: toolCtx.sessionId,
                abort: toolCtx.abort,
              }),
          );
          expect(dispatched.metadata?.nativeLeafDisposition).toEqual({ status: 'unknown' });
          return { output: dispatched.output, isError: false, metadata: dispatched.metadata };
        },
      },
    ];

    for (const tc of forgedCases) {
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
      expect(readOccurrenceStatus(producer), tc.key).toBe('unknown');
      expect(() => readReceipts(producer), tc.key).toThrow(
        'native-chapter-source-occurrence-unsettled',
      );
      expect(
        () =>
          adapter.transactionSync((tx) => {
            assertNativeOperationToolsSettledInTx(tx, [producer.operation]);
          }),
        tc.key,
      ).toThrow('native-operation-tool-effect-unknown');
    }
  });

  it('rejects replayed/cross-occurrence evidence, extra forged fields, and contradictory changed:true even with matching toolId', async () => {
    const params = { fields: ['world_setting'] };
    const variants: Array<
      readonly [
        string,
        (
          base: Record<string, unknown>,
          op: Record<string, unknown>,
        ) => { evidence: Record<string, unknown>; extraMeta?: Record<string, unknown> },
      ]
    > = [
      ['replay-occurrence-key', (b) => ({ evidence: { ...b, occurrenceKey: 'other:leaf' } })],
      ['replay-params-hash', (b) => ({ evidence: { ...b, paramsHash: '0'.repeat(64) } })],
      ['replay-manifest', (b) => ({ evidence: { ...b, manifestRevision: 'manifest-other' } })],
      [
        'replay-operation',
        (b, op) => ({ evidence: { ...b, operation: { ...op, sessionId: 'other-sess' } } }),
      ],
      ['extra-field', (b) => ({ evidence: { ...b, forgedExtra: true } })],
      [
        'extra-op-field',
        (b, op) => ({ evidence: { ...b, operation: { ...op, forgedExtra: true } } }),
      ],
      ['contradictory-changed-true', (b) => ({ evidence: b, extraMeta: { changed: true } })],
    ];
    for (const [key, mutate] of variants) {
      const producer = makeProducer(key, params);
      await executeNativeOperationTool({
        adapter,
        authority,
        services,
        actor: 'author',
        projectPath: projectDir,
        producer,
        params,
        qualify: () => undefined,
        execute: async (occ) => {
          const base = {
            kind: 'native-tool-no-effect',
            operation: occ.operation,
            occurrenceKey: occ.occurrenceKey,
            toolId: occ.toolId,
            paramsHash: occ.paramsHash,
            manifestRevision: occ.manifestRevision,
          };
          const { evidence, extraMeta } = mutate(base, { ...occ.operation });
          return {
            output: 'replayed noop',
            isError: false,
            metadata: {
              ok: true,
              applied: false,
              reason: 'no_stale_fields',
              ...extraMeta,
              nativeLeafDisposition: { status: 'failed-no-effect', evidence },
            },
          };
        },
      });
      expect(readOccurrenceStatus(producer), key).toBe('unknown');
      expect(() => readReceipts(producer), key).toThrow(
        'native-chapter-source-occurrence-unsettled',
      );
    }
  });
});
