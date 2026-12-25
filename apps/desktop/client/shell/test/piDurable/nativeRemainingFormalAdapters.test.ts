import Database from 'better-sqlite3';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmptyProjectDocument, loadProject, saveProject } from '../../main/sync';
import {
  createWorkflowRuntime,
  installGatewayServices,
  registerBuiltinTools,
  setTaskSlotResolver,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import type {
  ModelRef,
  NativeDialoguePorts,
  PiNativeOperationRef,
  WorkbenchTarget,
} from '@closure/shared-contracts';
import { setExecuteToolFn } from '../../../../agent/src/tool/remote';
import { __clearGatewayServicesForTest } from '../../../../agent/src/gateway/seam';
import { _setAuthorProfilePathForTest } from '../../../../agent/src/runtime/workflow';
const route = vi.hoisted(() => ({
  ports: {} as NativeDialoguePorts,
  home: '',
  receiptFailure: false,
  indexFailure: false,
}));
vi.mock('node:os', async (original) => {
  const module = await original<typeof import('node:os')>();
  const homedir = () => route.home || module.homedir();
  return { ...module, homedir, default: { ...module, homedir } };
});
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>()),
  prepareNativeDocSummaryContextForProject: () => undefined,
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
vi.mock('../../main/db/settingMdIndexer', async (original) => ({
  ...(await original<typeof import('../../main/db/settingMdIndexer')>()),
  reindexSettingMd: async () => !route.indexFailure,
}));
vi.mock('@closure/storage-engine/fs/gitOperations', () => ({
  isGitRepo: async () => true,
  initRepo: async () => undefined,
  statusCount: async () => 1,
  createNode: async () => ({ oid: '1'.repeat(40) }),
}));
vi.mock('../../main/runtime/piDurable/nativeOperationTool', async (original) => {
  const module =
    await original<typeof import('../../main/runtime/piDurable/nativeOperationTool')>();
  return {
    ...module,
    executeNativeOperationTool: (input: Parameters<typeof module.executeNativeOperationTool>[0]) =>
      module.executeNativeOperationTool({
        ...input,
        beforeSettle: (key) => {
          input.beforeSettle?.(key);
          if (route.receiptFailure) throw new Error('owned-receipt-loss');
        },
      }),
  };
});
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb } from '@closure/storage-engine/db';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../main/runtime/piDurable/nativeOrdinarySource';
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
  route.receiptFailure = false;
  route.indexFailure = false;
});
const writers = [
  {
    tool: 'overview_update',
    target: { domain: 'field', id: 'overview' },
    params: {
      name: 'Changed',
      theme: 'Changed theme',
      project_id: 'must-ignore',
      cover_image: 'must-ignore',
    },
  },
  {
    tool: 'story_decisions_update',
    target: { domain: 'field', id: 'story_decisions' },
    params: {
      actions: [
        {
          op: 'register',
          decision: {
            id: 'd1',
            summary: 'Changed',
            reason: 'Reason',
            risk: 'Risk',
            status: 'open',
          },
        },
      ],
    },
  },
  {
    tool: 'setting_md_update',
    target: { domain: 'setting', id: 'rules' },
    params: {
      settingId: 'rules',
      actions: [{ op: 'replace_span', anchor: { quote: 'Original' }, replacement: 'Changed' }],
    },
  },
  {
    tool: 'author_profile_update',
    target: { domain: 'profile', id: 'author' },
    params: { note: 'Changed observation' },
  },
] as const;
const scenarios = [
  'own',
  'own-false',
  'before-effect-aba',
  'after-own-drift',
  'foreign-target',
  'readonly',
  'cancel',
  'receipt-failure',
  'missing-capture',
  'params-tamper',
] as const;
const matrix = writers
  .flatMap((writer) => scenarios.map((scenario) => ({ writer, scenario: scenario as string })))
  .concat([
    { writer: writers[2], scenario: 'create-derived' },
    { writer: writers[2], scenario: 'index-failure' },
    { writer: writers[1], scenario: 'source-user' },
    { writer: writers[1], scenario: 'force' },
    { writer: writers[0], scenario: 'no-effect' },
    { writer: writers[1], scenario: 'no-effect' },
    { writer: writers[2], scenario: 'no-effect' },
    { writer: writers[0], scenario: 'all-keys' },
    { writer: writers[1], scenario: 'list-lifecycle' },
    { writer: writers[2], scenario: 'style' },
  ]);
it.each(matrix)(
  '$writer.tool real ordinary protocol: $scenario',
  async ({ writer, scenario }) => {
    route.home = mkdtempSync(path.join(tmpdir(), 'remaining-formal-home-'));
    const root = path.join(route.home, 'work');
    mkdirSync(root);
    roots.push(root);
    allowPath(root);
    const doc = createEmptyProjectDocument('Original');
    if (scenario === 'list-lifecycle')
      doc.novel = {
        chapters: [],
        story_decisions: [
          {
            id: 'd0',
            summary: 'Preserved history',
            reason: 'Original reason',
            risk: 'Original risk',
            status: 'decided',
            source: 'director',
            alternatives: ['Preserved alternative'],
            landingState: 'Preserved landing fact',
            createdAt: '2026-10-01T00:00:00Z',
          },
        ],
      };
    saveProject(root, doc);
    ensureProject({
      name: 'Original',
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });
    mkdirSync(path.join(root, 'settings'));
    writeFileSync(
      path.join(root, 'settings/rules.md'),
      '---\nid: rules\n---\n# Rules\n\nOriginal\n',
    );
    if (scenario === 'style')
      writeFileSync(path.join(root, 'settings/style.md'), '# Style\n\nOriginal\n');
    const profilePath = path.join(route.home, '.closure/author_profile.md');
    mkdirSync(path.dirname(profilePath), { recursive: true });
    writeFileSync(profilePath, 'Author preface\n');
    _setAuthorProfilePathForTest(profilePath);
    const file =
      writer.tool === 'setting_md_update'
        ? path.join(root, scenario === 'style' ? 'settings/style.md' : 'settings/rules.md')
        : writer.tool === 'author_profile_update'
          ? profilePath
          : path.join(root, 'project.yaml');
    const before = readFileSync(file);
    const docBefore = readFileSync(path.join(root, 'project.yaml'));
    const identity = resolveProjectWorkIdentity(root);
    if (!identity.ok) throw new Error(identity.errorKind);
    const ref = { keyId: 'owned', modelId: 'bounded' };
    setTaskSlotResolver(() => ref);
    registerBuiltinTools();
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
    const params: Record<string, unknown> =
      scenario === 'create-derived'
        ? { actions: [{ op: 'create_file', title: 'rules', content: 'Changed new setting' }] }
        : structuredClone(writer.params);
    if (scenario === 'own-false') params.autoApply = false;
    if (scenario === 'source-user')
      (params.actions as { decision: { source?: string } }[])[0].decision.source = 'user';
    if (scenario === 'force') params.force = true;
    if (scenario === 'all-keys')
      Object.assign(params, {
        logline: 'Changed logline',
        synopsis: 'Changed synopsis',
        genre: 'Changed genre',
        tone: 'Changed tone',
      });
    if (scenario === 'list-lifecycle')
      params.actions = [
        {
          op: 'supersede',
          oldId: 'd0',
          decision: {
            id: 'd1',
            summary: 'Changed',
            reason: 'New reason',
            risk: 'New risk',
            status: 'open',
            source: 'workbench',
          },
        },
        { op: 'drop', id: 'd1', reason: 'Retained drop reason' },
        {
          op: 'register',
          decision: {
            id: 'd2',
            summary: 'Next',
            reason: 'Next reason',
            risk: 'Next risk',
            status: 'open',
            source: 'director',
          },
        },
      ];
    if (scenario === 'style') params.settingId = 'style';
    if (scenario === 'no-effect') {
      if (writer.tool === 'overview_update') {
        for (const key of Object.keys(params)) delete params[key];
        params.name = 'Original';
      }
      if (writer.tool === 'story_decisions_update')
        params.actions = [
          {
            op: 'supersede',
            oldId: 'missing',
            decision: {
              id: 'd2',
              summary: 'Changed',
              reason: 'Reason',
              risk: 'Risk',
              status: 'open',
            },
          },
        ];
      if (writer.tool === 'setting_md_update')
        params.actions = [
          { op: 'replace_span', anchor: { quote: 'Missing anchor' }, replacement: 'Changed' },
        ];
    }
    const target: WorkbenchTarget =
      scenario === 'create-derived'
        ? { domain: 'setting', id: 'rules-2' }
        : scenario === 'style'
          ? { domain: 'setting', id: 'style' }
          : writer.target;
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        calls++;
        const db = new Database(path.join(root, '.closure/runtime/pi-durable.sqlite'), {
          readonly: true,
        });
        try {
          const row = db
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
            const basis = JSON.parse(revisions.native_chapter_source_basis);
            expect(basis.document.sha256).toMatch(/^[a-f0-9]{64}$/);
            expect(basis.settings).toHaveLength(scenario === 'style' ? 2 : 1);
            expect(basis.profile.source.sha256).toMatch(/^[a-f0-9]{64}$/);
          }
        } finally {
          db.close();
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
                  id: 'formal-scope',
                  text: 'Apply this exact formal update?',
                  expectedRevision: 0,
                  scope: {
                    taskId: 'placeholder',
                    goal: 'Exact update',
                    targets: [
                      scenario === 'foreign-target' ? { domain: 'field', id: 'outline' } : target,
                    ],
                    toolIds: [writer.tool],
                    termination: { kind: 'task', taskId: 'placeholder' },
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
                arguments: JSON.stringify({ toolIds: [writer.tool] }),
              },
            ],
          };
        if (calls === 3)
          return {
            ...response,
            finishReason: 'tool_use',
            toolCalls: [{ id: 'write', name: writer.tool, arguments: JSON.stringify(params) }],
          };
        return response;
      },
    });
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'remaining-formal-owned',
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
          const token = captureNativeAuthorOperation(input, { planId: 'owned' }, () => ({
            ceilingTokens: 1000000,
          }));
          if (token && scenario !== 'missing-capture') captureNativeOrdinarySource(token, root);
          return token;
        },
      },
      generate: async () => {
        throw new Error('no second model runner');
      },
    });
    const session = runtime.createSession({
      agentName: 'formal-author',
      projectPath: root,
      mode: 'discussion',
    });
    const abort = new AbortController();
    aborts.push(abort);
    setExecuteToolFn(async (id, args, ctx) => {
      if (id === writer.tool) {
        if (scenario === 'before-effect-aba') {
          writeFileSync(file, Buffer.concat([before, Buffer.from('\nExternal')]));
          writeFileSync(file, before);
        }
        if (scenario === 'readonly') {
          const authority = await host.ports.readNativeWorkbench!({
            projectPath: root,
            sessionId: session.id,
          });
          await host.ports.revokeNativeWorkbenchExecution!({
            projectPath: root,
            sessionId: session.id,
            expectedRevision: authority!.revision,
          });
        }
        if (scenario === 'cancel') abort.abort();
        if (scenario === 'receipt-failure') route.receiptFailure = true;
        if (scenario === 'index-failure') route.indexFailure = true;
      }
      const actualParams =
        scenario === 'params-tamper' && id === writer.tool
          ? { ...(args as Record<string, unknown>), unboundOperand: 'foreign' }
          : (args as Record<string, unknown>);
      const result = await handleToolExecute({ toolId: id, params: actualParams, ...ctx });
      if (id === 'workbench_request_execution') published = true;
      if (id === writer.tool) {
        writes.push(result);
        if (scenario === 'after-own-drift')
          writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.from('\n# External')]));
      }
      return result;
    });
    const run = runtime.streamMessage({
      sessionId: session.id,
      content: 'Ask, then apply the exact formal update.',
      runPlan: { planId: 'owned' },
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
    await vi.waitFor(
      () => {
        if (done && !published) throw new Error(String(failure));
        expect(published).toBe(true);
      },
      { timeout: 5000 },
    );
    const state = await host.ports.readNativeWorkbench!({
      projectPath: root,
      sessionId: session.id,
    });
    await host.ports.answerNativeWorkbenchExecution!({
      projectPath: root,
      sessionId: session.id,
      id: 'actual-author-answer',
      questionId: 'formal-scope',
      allow: true,
      text: 'Yes, exactly the specified target.',
      scope:
        scenario === 'foreign-target'
          ? { ...state!.question!.proposedScope, targets: [{ domain: 'field', id: 'outline' }] }
          : state!.question!.proposedScope,
      expectedRevision: state!.revision,
    });
    await runtime.refreshWorkbenchAuthority(session.id);
    runtime.resolveQuestion(session.id, 'workbench-execution:formal-scope', {
      kind: 'candidate',
      index: 0,
      text: 'Yes, exactly the specified target.',
    });
    await run.catch((error) => {
      failure = error;
    });
    const success = [
      'own',
      'own-false',
      'index-failure',
      'create-derived',
      'after-own-drift',
      'all-keys',
      'list-lifecycle',
      'style',
    ].includes(scenario);
    if (success) {
      expect(writes[0], JSON.stringify({ failure: String(failure), writes })).toMatchObject({
        metadata: { ok: true, applied: true },
      });
      if (writer.tool === 'overview_update') {
        expect(loadProject(root)!.meta).toMatchObject({
          name: 'Changed',
          theme: 'Changed theme',
          id: doc.meta.id,
        });
        expect(loadProject(root)!.meta.project_id).toBe(doc.meta.project_id);
      }
      if (scenario === 'all-keys')
        expect(loadProject(root)!.meta).toMatchObject({
          logline: 'Changed logline',
          synopsis: 'Changed synopsis',
          genre: 'Changed genre',
          tone: 'Changed tone',
        });
      if (writer.tool === 'story_decisions_update') {
        if (scenario === 'list-lifecycle')
          expect(loadProject(root)!.novel!.story_decisions).toMatchObject([
            {
              id: 'd0',
              status: 'superseded',
              supersededBy: 'd1',
              source: 'director',
              alternatives: ['Preserved alternative'],
              landingState: 'Preserved landing fact',
              createdAt: '2026-10-01T00:00:00Z',
            },
            {
              id: 'd1',
              status: 'dropped',
              source: 'workbench',
              dropReason: 'Retained drop reason',
            },
            { id: 'd2', status: 'open', source: 'director' },
          ]);
        else
          expect(loadProject(root)!.novel!.story_decisions![0]).toMatchObject({
            id: 'd1',
            summary: 'Changed',
          });
      }
      if (writer.tool === 'setting_md_update') {
        if (scenario === 'create-derived') {
          expect(readFileSync(file)).toEqual(before);
          expect(readFileSync(path.join(root, 'settings/rules-2.md'), 'utf8')).toContain('Changed');
        } else expect(readFileSync(file, 'utf8')).toContain('Changed');
        if (scenario === 'index-failure') expect(writes[0].metadata?.indexed).toBe(false);
      }
      if (writer.tool === 'author_profile_update') {
        expect(readFileSync(file, 'utf8').startsWith(before.toString())).toBe(true);
        expect(readFileSync(file, 'utf8')).toContain('Changed observation');
      }
      const receipts = await host.ports.readNativeOperationSourceReceipts!({
        operation: original!,
      });
      expect(receipts).toHaveLength(1);
      const cold = await createNativeChapterSourceValidator({
        projectPath: root,
        operation: original!,
        readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
        readReceipts: host.ports.readNativeOperationSourceReceipts!,
      });
      if (scenario === 'after-own-drift')
        await expect(cold.validateSource()).rejects.toThrow(/drift/);
      else await expect(cold.validateSource()).resolves.toBeUndefined();
      expect(calls, JSON.stringify(writes)).toBe(scenario === 'after-own-drift' ? 3 : 4);
      if (scenario === 'own') {
        const snapshot = readFileSync(file);
        await host.close();
        const reopened = await openClosureDialogueHost({
          projectPath: root,
          gateway,
          workbenchSources: sourceLifecycleReadPort,
          resolveWorkbenchIdentity: () => identity.identity,
          runBudgetPlans: { resolve: () => ({ ceilingTokens: 1000000 }) },
        });
        hosts.push(reopened);
        const recovered = await createNativeChapterSourceValidator({
          projectPath: root,
          operation: original!,
          readOriginalSourceRevisions: reopened.ports.readNativeOperationSourceRevisions!,
          readReceipts: reopened.ports.readNativeOperationSourceReceipts!,
        });
        await recovered.validateSource();
        expect(readFileSync(file)).toEqual(snapshot);
        expect(calls).toBe(4);
      }
    } else if (scenario === 'receipt-failure') {
      expect(readFileSync(file)).not.toEqual(before);
      expect(calls).toBe(3);
      await expect(
        host.ports.readNativeOperationSourceReceipts!({ operation: original! }),
      ).rejects.toThrow();
    } else {
      expect(readFileSync(file)).toEqual(before);
      expect(readFileSync(path.join(root, 'project.yaml'))).toEqual(docBefore);
      expect(writes[0]?.metadata?.applied).not.toBe(true);
      if (scenario === 'no-effect') {
        expect(calls, JSON.stringify(writes)).toBe(4);
        expect(writes[0].metadata?.nativeLeafDisposition).toMatchObject({
          status: 'failed-no-effect',
        });
        expect(
          await host.ports.readNativeOperationSourceReceipts!({ operation: original! }),
        ).toEqual([]);
      }
    }
    expect(writes.length).toBeLessThanOrEqual(1);
    expect(existsSync(path.join(root, '.closure/runtime/pi-durable.sqlite'))).toBe(true);
  },
  60000,
);
