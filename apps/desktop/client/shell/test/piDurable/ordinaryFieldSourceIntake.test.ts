import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createEmptyProjectDocument,
  loadProject,
  onFieldEdited,
  saveProject,
} from '../../main/sync';
import {
  createWorkflowRuntime,
  installGatewayServices,
  registerBuiltinTools,
  setTaskSlotResolver,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import {
  assetCardsSchema,
  type ModelRef,
  type NativeDialoguePorts,
  type PiNativeOperationRef,
} from '@closure/shared-contracts';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { resolvePersistingEffects } from '../../../../agent/src/gateway/dispatch';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
const route = vi.hoisted(() => ({ ports: {} as NativeDialoguePorts }));
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>()),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_, key) => route.ports[key as keyof NativeDialoguePorts] },
  ),
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveEmbeddingModel: () => null,
    resolveRerankModel: () => null,
    resolveSummaryModel: () => null,
    resolveModel: (ref: ModelRef) => ({
      ...ref,
      protocol: 'openai-compatible',
      baseUrl: 'http://owned.invalid',
      apiKey: 'offline',
      capability: 'text',
    }),
    handleGenerateText: () => {
      throw new Error('no provider');
    },
    handleGenerateTextStream: () => {
      throw new Error('no provider');
    },
  })),
);
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  captureNativeOrdinarySource,
  readNativeOrdinarySource,
} from '../../main/runtime/piDurable/nativeOrdinarySource';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
const hosts: ClosureDialogueHost[] = [],
  roots: string[] = [],
  aborts: AbortController[] = [];
afterEach(async () => {
  for (const abort of aborts.splice(0)) abort.abort();
  while (hosts.length) await hosts.pop()!.close();
  for (const root of roots.splice(0)) revokePath(root);
  setExecuteToolFn(undefined);
  setTaskSlotResolver(undefined);
  __clearGatewayServicesForTest();
  closeDb();
});

it('native local effect classification preserves legacy draft and unknown read semantics', () => {
  expect(resolvePersistingEffects('promise_ledger_update', {})).toEqual([]);
  expect(resolvePersistingEffects('promise_ledger_update', { autoApply: false })).toEqual([]);
  expect(resolvePersistingEffects('promise_ledger_update', { autoApply: true })).toEqual(['write']);
  expect(resolvePersistingEffects('promise_ledger_update', {}, true)).toEqual(['write']);
  expect(resolvePersistingEffects('promise_ledger_update', { autoApply: false }, true)).toEqual([
    'write',
  ]);
  expect(resolvePersistingEffects('unknown_remote_read', {}, true)).toEqual([]);
});

it.each([
  'own',
  'own-false',
  'own-promise',
  'own-promise-false',
  'before-provider-drift',
  'before-provider-aba',
  'after-own-drift',
  'missing-capture',
  'restore-next-turn',
  'restore-pending-question',
] as const)(
  'ordinary field source intake: %s',
  async (scenario) => {
    const promise = scenario.startsWith('own-promise');
    const toolId = promise ? 'promise_ledger_update' : 'asset_cards_update';
    const fieldId = promise ? 'promise_registry' : 'asset_cards';
    const currentValue = (value: NonNullable<ReturnType<typeof loadProject>>) =>
      promise
        ? (value.promise_registry?.promises[0]?.title ?? 'Original')
        : value.asset_cards![0].name;
    const root = mkdtempSync(path.join(tmpdir(), 'ordinary-field-source-'));
    roots.push(root);
    allowPath(root);
    const doc = createEmptyProjectDocument('Ordinary field source');
    doc.asset_cards = assetCardsSchema.parse([{ id: 'c1', type: 'character', name: 'Original' }]);
    saveProject(root, doc);
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    const identity = resolveProjectWorkIdentity(root);
    if (!identity.ok) throw new Error(identity.errorKind);
    const ref = { keyId: 'owned', modelId: 'bounded' };
    setTaskSlotResolver(() => ref);
    registerBuiltinTools();
    _setAuthorProfilePathForTest(path.join(root, 'owned-profile.md'));
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    let calls = 0,
      published = false,
      done = false,
      failure: unknown,
      original: PiNativeOperationRef | undefined;
    const writes: Awaited<ReturnType<typeof handleToolExecute>>[] = [];
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        calls++;
        // The actual original binding exists BEFORE the first paid/provider release.
        const database = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          const row = database
            .prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid DESC LIMIT 1')
            .get() as { binding_json: string };
          const revisions = JSON.parse(row.binding_json).authority.revisions;
          const snapshot = JSON.parse(revisions['closure.operation']);
          original = {
            projectPath: root,
            sessionId: snapshot.sessionId,
            originalRequestId: snapshot.originalRequestId,
          };
          if (scenario !== 'missing-capture') {
            expect(revisions['closure.operation-source-validation']).toBe('required');
            expect(revisions.native_chapter_source_basis_sha256).toMatch(/^[a-f0-9]{64}$/);
            expect(
              JSON.parse(revisions.native_chapter_source_basis).fields[fieldId].fieldVersion,
            ).toBe(scenario === 'restore-next-turn' && calls >= 4 ? 1 : 0);
          }
        } finally {
          database.close();
        }
        const response = {
          model: 'bounded',
          text: 'Done.',
          finishReason: 'stop' as const,
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        };
        if (calls === 1)
          return {
            ...response,
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'q',
                name: 'workbench_request_execution',
                arguments: JSON.stringify({
                  id: 'field-scope',
                  text: 'Change only the selected cards?',
                  expectedRevision: 0,
                  scope: {
                    taskId: 'model-placeholder',
                    goal: 'Exact selected field update',
                    targets: [{ domain: 'field', id: fieldId }],
                    toolIds: [toolId],
                    termination:
                      scenario === 'restore-next-turn'
                        ? {
                            kind: 'continuing',
                            condition: 'Until the author revokes or changes source by restoring.',
                          }
                        : { kind: 'task', taskId: 'model-placeholder' },
                  },
                }),
              },
            ],
          };
        if (calls === 2)
          return {
            ...response,
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'discover',
                name: 'discover_tools',
                arguments: JSON.stringify({ toolIds: [toolId] }),
              },
            ],
          };
        if (calls === 3)
          return {
            ...response,
            finishReason: 'tool_use',
            toolCalls: [
              {
                id: 'write',
                name: toolId,
                arguments: JSON.stringify({
                  actions: promise
                    ? [
                        {
                          type: 'add_promise',
                          promise: {
                            id: 'promise-one',
                            title: 'Native changed',
                            summary: 'Promise summary',
                            category: 'setup_payoff',
                          },
                        },
                      ]
                    : [{ op: 'update_card', cardId: 'c1', patch: { name: 'Native changed' } }],
                  ...(scenario.endsWith('-false') ? { autoApply: false } : {}),
                }),
              },
            ],
          };
        return response;
      },
    });
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'ordinary-field-source',
      contextWindow: 100000,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      workbenchSources: sourceLifecycleReadPort,
      resolveWorkbenchIdentity: () => identity.identity,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
    });
    hosts.push(host);
    route.ports = host.ports;
    const runtime = createWorkflowRuntime({
      nativeDialogue: {
        ...host.ports,
        captureNativeAuthorOperation: (input) => {
          const token = captureNativeAuthorOperation(input, { planId: 'owned-plan' }, () => ({
            ceilingTokens: 1000000,
          }));
          if (token && scenario !== 'missing-capture') {
            captureNativeOrdinarySource(token, root);
            expect(() => captureNativeOrdinarySource(token, root)).toThrow('already-captured');
            expect(() => readNativeOrdinarySource(token, path.join(root, 'foreign'))).toThrow(
              'untrusted',
            );
            if (scenario === 'before-provider-drift' || scenario === 'before-provider-aba') {
              onFieldEdited(root, 'asset_cards', [
                { id: 'c1', type: 'character', name: 'External' },
              ]);
              if (scenario === 'before-provider-aba')
                onFieldEdited(root, 'asset_cards', doc.asset_cards);
            }
          }
          return token;
        },
      },
      generate: async () => {
        throw new Error('no second model executor');
      },
    });
    const session = runtime.createSession({
      agentName: 'source-author',
      projectPath: root,
      mode: 'discussion',
    });
    setExecuteToolFn(async (id, params, ctx) => {
      const result = await handleToolExecute({
        toolId: id,
        params: params as Record<string, unknown>,
        ...ctx,
      });
      if (id === 'workbench_request_execution') published = true;
      if (id === toolId) {
        writes.push(result);
        if (scenario === 'after-own-drift')
          onFieldEdited(root, 'asset_cards', [
            { id: 'c1', type: 'character', name: 'External after own' },
          ]);
      }
      return result;
    });
    const abort = new AbortController();
    aborts.push(abort);
    const run = runtime.streamMessage({
      sessionId: session.id,
      content: 'Ask, then update only asset cards.',
      runPlan: { planId: 'owned-plan' },
      abortSignal: abort.signal,
      sendEvent: () => undefined,
    });
    void run.then(
      () => {
        done = true;
      },
      (error) => {
        failure = error;
        done = true;
      },
    );
    if (!scenario.startsWith('before-provider')) {
      await vi.waitFor(
        () => {
          if (done && !published) throw new Error(String(failure));
          expect(published).toBe(true);
        },
        { timeout: 5000 },
      );
      const authority = await host.ports.readNativeWorkbench!({
        projectPath: root,
        sessionId: session.id,
      });
      if (scenario === 'restore-pending-question') {
        await host.invalidateForSourceRestore();
        const restored = await host.ports.readNativeWorkbench!({
          projectPath: root,
          sessionId: session.id,
        });
        expect(restored).toMatchObject({ state: 'discussion', revision: authority!.revision + 1 });
        expect(restored!.question).toBeUndefined();
        await expect(
          host.ports.answerNativeWorkbenchExecution!({
            projectPath: root,
            sessionId: session.id,
            id: 'late-old-answer',
            questionId: 'field-scope',
            allow: true,
            text: 'Old question answer',
            scope: authority!.question!.proposedScope,
            expectedRevision: authority!.revision,
          }),
        ).rejects.toThrow();
        abort.abort();
        await run.catch(() => undefined);
        expect(calls).toBe(1);
        expect(writes).toHaveLength(0);
        expect(loadProject(root)!.asset_cards![0].name).toBe('Original');
        return;
      }
      await host.ports.answerNativeWorkbenchExecution!({
        projectPath: root,
        sessionId: session.id,
        id: 'author-answer',
        questionId: 'field-scope',
        allow: true,
        text: 'Yes, exactly that field.',
        scope: authority!.question!.proposedScope,
        expectedRevision: authority!.revision,
      });
      await runtime.refreshWorkbenchAuthority(session.id);
      runtime.resolveQuestion(session.id, 'workbench-execution:field-scope', {
        kind: 'candidate',
        index: 0,
        text: 'Yes, exactly that field.',
      });
    }
    await run.catch((error) => {
      failure = error;
    });
    if (scenario.startsWith('before-provider')) {
      expect(calls).toBe(0);
      expect(writes).toHaveLength(0);
      return;
    }
    if (scenario === 'missing-capture') {
      expect(writes).toHaveLength(1);
      expect(writes[0].metadata?.applied).not.toBe(true);
      expect(loadProject(root)!.asset_cards![0].name).toBe('Original');
      return;
    }
    expect(writes[0], String(failure)).toMatchObject({ metadata: { ok: true, applied: true } });
    expect(currentValue(loadProject(root)!)).toBe(
      scenario === 'after-own-drift' ? 'External after own' : 'Native changed',
    );
    expect(calls).toBe(scenario === 'after-own-drift' ? 3 : 4);
    const revisions = await host.ports.readNativeOperationSourceRevisions!({
      operation: original!,
    });
    // Own transitions do not overwrite the canonical original projection.
    expect(JSON.parse(revisions.native_chapter_source_basis).fields[fieldId].fieldVersion).toBe(0);
    const receipts = await host.ports.readNativeOperationSourceReceipts!({ operation: original! });
    expect(receipts).toHaveLength(1);
    const cold = await createNativeChapterSourceValidator({
      projectPath: root,
      operation: original!,
      readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
      readReceipts: host.ports.readNativeOperationSourceReceipts!,
    });
    if (scenario === 'after-own-drift')
      await expect(cold.validateSource()).rejects.toThrow('drift');
    else await expect(cold.validateSource()).resolves.toBeUndefined();
    expect(readFileSync(path.join(root, 'project.yaml'), 'utf8')).toContain(
      scenario === 'after-own-drift' ? 'External after own' : 'Native changed',
    );
    if (scenario === 'restore-next-turn') {
      const before = await host.ports.readNativeWorkbench!({
        projectPath: root,
        sessionId: session.id,
      });
      expect(before!.state).toBe('execution');
      expect(await host.invalidateForSourceRestore()).toBeGreaterThan(0);
      const revoked = await host.ports.readNativeWorkbench!({
        projectPath: root,
        sessionId: session.id,
      });
      expect(revoked).toMatchObject({
        state: 'discussion',
        revision: before!.revision + 1,
        grant: { answerEntryId: before!.grant!.answerEntryId },
      });
      expect(revoked!.grant!.revokedAtMs).toEqual(expect.any(Number));
      expect(revoked!.question).toBeUndefined();
      await host.invalidateForSourceRestore();
      expect(
        await host.ports.readNativeWorkbench!({ projectPath: root, sessionId: session.id }),
      ).toEqual(revoked);
      await runtime.streamMessage({
        sessionId: session.id,
        content: 'Discuss after restore; no new permission.',
        runPlan: { planId: 'owned-plan' },
        abortSignal: abort.signal,
        sendEvent: () => undefined,
      });
      expect(calls).toBe(5);
      expect(writes).toHaveLength(1);
      expect(
        await host.ports.readNativeWorkbench!({ projectPath: root, sessionId: session.id }),
      ).toEqual(revoked);
      await expect(
        host.ports.assertNativeWorkbenchEffect!({
          projectPath: root,
          sessionId: session.id,
          originalRequestId: original!.originalRequestId,
          effect: {
            taskId: original!.originalRequestId,
            toolId: 'asset_cards_update',
            targets: [{ domain: 'field', id: 'asset_cards' }],
          },
        }),
      ).rejects.toThrow();
      await host.close();
      const reopened = await openClosureDialogueHost({
        projectPath: root,
        gateway,
        workbenchSources: sourceLifecycleReadPort,
        resolveWorkbenchIdentity: () => identity.identity,
        runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
      });
      hosts.push(reopened);
      expect(
        await reopened.ports.readNativeWorkbench!({ projectPath: root, sessionId: session.id }),
      ).toEqual(revoked);
      expect(calls).toBe(5);
    }
  },
  30000,
);
