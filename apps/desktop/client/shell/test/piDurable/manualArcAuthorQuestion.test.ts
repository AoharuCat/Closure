// CR7: genuine manual native input, original HTTP child, fresh author grant and writer.
import { afterEach, expect, it, vi } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import type {
  ArcAuditResult,
  ModelConfig,
  NativeDialoguePorts,
  WorkbenchAuthority,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
const fixture = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs'),
    paths = process.getBuiltinModule('node:path');
  const root = fs.mkdtempSync(
    paths.join(
      process.env.NATIVE_ARC_TEST_ROOT ?? process.getBuiltinModule('node:os').tmpdir(),
      'm-',
    ),
  );
  return { root, config: undefined as ModelConfig | undefined, ports: {} as NativeDialoguePorts };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const owned = { ...actual, homedir: () => fixture.root };
  return { ...owned, default: owned };
});
vi.mock('electron', () => ({
  app: { getPath: () => fixture.root, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: {},
}));
vi.mock('../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../main/runtime/piDurable/dialogueHostRegistry')>()),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_, key) => fixture.ports[key as keyof NativeDialoguePorts] },
  ),
  captureNativeOriginalRequestBookendForProject: async (
    input: Parameters<ClosureDialogueHost['captureOriginalRequestBookendQueued']>[0],
  ) => {
    if (host) return host.captureOriginalRequestBookendQueued(input);
    throw new Error('native-original-request-live-owner-unavailable');
  },
  captureResearchToolParentForProject: () => {
    throw new Error('TEST fixture never captures browser research parent');
  },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('no credential encryption');
  },
  decrypt: () => {
    throw new Error('no real credential');
  },
}));
// Same admitted composition-fixture Git adapter as the frozen Arc suite. The
// actual native checkpoint path runs; this suite makes no Git acceptance claim.
vi.mock('@closure/storage-engine/fs/gitOperations', () => ({
  isGitRepo: async () => true,
  initRepo: async () => undefined,
  statusCount: async () => 1,
  createNode: async () => ({ oid: '1'.repeat(40) }),
}));
import {
  createWorkflowRuntime,
  registerBuiltinTools,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  setTaskSlotResolver,
  setExecuteToolFn,
  __clearGatewayServicesForTest,
} from '@closure/desktop-agent';
import { registry } from '../../../../agent/src/tool/registry';
import { executeChainToolCall } from '../../../../agent/src/gateway';
import { closeDb as closeAgentDb } from '../../../../agent/src/agent/persistence';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { listLatestArcSummaries } from '../../main/db/arcSummaryRepository';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  captureNativeManualChapterAction,
  manualChapterOperation,
} from '../../main/runtime/piDurable/nativeManualChapterAction';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import { readNativeCompletedArcAudit } from '../../main/runtime/piDurable/nativeArcCompletion';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveProjectWorkIdentity, sourceLifecycleReadPort } from '../../main/fs/sourceObserver';
const audit: ArcAuditResult = {
  arcRef: 'real-manual-arc',
  arcKind: 'volume',
  span: { fromEpisodeIndex: 1, toEpisodeIndex: 1 },
  findings: [],
  degraded: false,
  arcSummary: {
    synopsis: 'TEST synthetic audit, not semantic verification',
    lineSections: [],
    characterArcs: [],
    openThreads: [],
  },
};
let host: ClosureDialogueHost | undefined,
  server: Server | undefined,
  project: string | undefined,
  stop: AbortController | undefined;
const bodies: Promise<unknown>[] = [],
  pending = new Set<Promise<unknown>>();
const nativeBodies: Promise<unknown>[] = [],
  nativePending = new Set<Promise<unknown>>();
const retain = <T>(body: Promise<T>) => {
  bodies.push(body);
  pending.add(body);
  void body.then(
    () => pending.delete(body),
    () => pending.delete(body),
  );
  return body;
};
const failures: string[] = [],
  http: { complete: boolean; finished: boolean; closedEarly?: boolean }[] = [];
afterEach(async () => {
  if (pending.size || nativePending.size)
    stop?.abort(new DOMException('TEST owned fixture Stop', 'AbortError'));
  const settled = await Promise.allSettled(bodies.splice(0));
  const nativeSettled = await Promise.allSettled(nativeBodies.splice(0));
  try {
    if (host) await host.close();
  } finally {
    host = undefined;
    try {
      if (server)
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => (error ? reject(error) : resolve())),
        );
    } finally {
      server = undefined;
      closeDb();
      if (project) {
        closeAgentDb(project);
        revokePath(project);
      }
      setExecuteToolFn(undefined);
      setTaskSlotResolver(undefined);
      __clearGatewayServicesForTest();
      fixture.ports = {} as NativeDialoguePorts;
    }
  }
  writeFileSync(
    path.join(fixture.root, 'CLOSED.json'),
    JSON.stringify(
      {
        http,
        failures,
        originalBodies: settled.map((value) => value.status),
        nativeBodies: nativeSettled.map((value) => value.status),
      },
      null,
      2,
    ),
  );
  expect(failures).toEqual([]);
  expect(http.every((row) => row.complete && row.finished && row.closedEarly !== true)).toBe(true);
  const errors = settled.flatMap((value) => (value.status === 'rejected' ? [value.reason] : []));
  if (errors.length)
    throw new AggregateError(errors, 'original CR7 bodies failed before normal resource joins');
});
type Scenario = 'allow' | 'decline' | 'unanswered' | 'foreign' | 'old-grant' | 'source-change';
async function run(scenario: Scenario) {
  fixture.root = mkdtempSync(path.join(path.dirname(fixture.root), 'm-'));
  failures.length = 0;
  http.length = 0;
  project = path.join(fixture.root, 'w');
  mkdirSync(path.join(project, 'chapters'), { recursive: true });
  allowPath(project);
  stop = new AbortController();
  const doc = createEmptyProjectDocument('TEST CR7 manual Arc', 'novel');
  Object.assign(doc, {
    episode_outlines: [
      { id: 'ep-one', index: 0, title: 'One', chapterId: 'one' },
      { id: 'ep-two', index: 1, title: 'Two', chapterId: 'two' },
    ],
    novel: {
      chapters: ['one', 'two'].map((id, index) => ({
        id,
        title: id,
        sort_order: index,
        sections: [{ id: `section-${id}`, sort_order: 0, content_file: `chapters/${id}.md` }],
      })),
    },
    arc_registry: {
      version: 1,
      beats: [
        {
          id: 'start',
          arcRef: audit.arcRef,
          arcKind: 'volume',
          episodeId: 'ep-two',
          episodeIndex: 1,
          action: 'advance',
          note: 'authored plan retained',
        },
        {
          id: 'end',
          arcRef: audit.arcRef,
          arcKind: 'volume',
          episodeId: 'ep-two',
          episodeIndex: 1,
          action: 'close',
          grounding: 'TEST ending',
        },
      ],
    },
  });
  saveProject(project, doc);
  writeFileSync(path.join(project, 'chapters/one.md'), 'TEST manual original ONE');
  writeFileSync(path.join(project, 'chapters/two.md'), 'TEST manual original TWO');
  const originalYaml = readFileSync(path.join(project, 'project.yaml'));
  const registered = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    path: project,
    localFingerprint: project,
  });
  let sequence = 0;
  server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      const body = JSON.parse(bytes.toString()) as {
        model: string;
        stream: boolean;
        messages: { role: string }[];
      };
      const id = ++sequence;
      writeFileSync(path.join(fixture.root, `HTTP-${id}.request.bin`), bytes);
      const fact = { complete: request.complete, finished: false, closedEarly: false };
      http.push(fact);
      if (
        request.method !== 'POST' ||
        request.url !== '/v1/chat/completions' ||
        body.model !== 'TEST-manual-arc' ||
        body.stream !== false ||
        id > 2
      )
        throw new Error('unexpected TEST physical request');
      const reads = body.messages.filter((message) => message.role === 'tool').length;
      const message =
        reads < 1
          ? {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: `TEST-read-${id}`,
                  type: 'function',
                  function: {
                    name: 'read_chapters',
                    arguments: JSON.stringify({ mode: 'full_text', chapterId: 'two' }),
                  },
                },
              ],
            }
          : { role: 'assistant', content: JSON.stringify(audit) };
      const payload = JSON.stringify({
        id: `TEST-${id}`,
        object: 'chat.completion',
        model: 'TEST-manual-arc',
        choices: [{ index: 0, message, finish_reason: reads < 1 ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 4, completion_tokens: 7, total_tokens: 11 },
      });
      writeFileSync(path.join(fixture.root, `HTTP-${id}.response.bin`), payload);
      response.once('finish', () => {
        fact.finished = true;
      });
      response.once('close', () => {
        fact.closedEarly = !response.writableFinished;
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(payload);
    })().catch((error) => {
      failures.push(String(error));
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: String(error) } }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server!.once('error', reject);
    server!.listen(0, '127.0.0.1', () => {
      server!.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST peer address absent');
  const ref = { keyId: 'TEST-manual-key', modelId: 'TEST-manual-arc' };
  fixture.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'TEST/local synthetic cost',
        protocol: 'openai-compatible',
        apiKey: 'public-TEST',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        streamingDisabled: true,
        models: [
          {
            id: ref.modelId,
            alias: 'TEST Arc',
            enabled: true,
            capability: 'text',
            defaults: { contextWindow: 100000, maxOutputTokens: 4096 },
          },
        ],
      },
    ],
  };
  setTaskSlotResolver(() => ({ ...ref, thinking: 'off' }));
  registerBuiltinTools();
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  const gateway = createGatewayModels();
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'TEST local HTTP contract',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const identity = resolveProjectWorkIdentity(project);
  if (!identity.ok) throw new Error(identity.errorKind);
  host = await openClosureDialogueHost({
    projectPath: project,
    gateway,
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkIdentity: () => identity.identity,
    resolveWorkbenchIdentity: () => identity.identity,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 8000000 }) },
  });
  const ports = {
    ...host.ports,
    createNativeChapterSourceValidator: (
      input: Parameters<NonNullable<NativeDialoguePorts['createNativeChapterSourceValidator']>>[0],
    ) =>
      createNativeChapterSourceValidator({
        ...input,
        readOriginalSourceRevisions: host!.ports.readNativeOperationSourceRevisions!,
        readReceipts: host!.ports.readNativeOperationSourceReceipts!,
      }),
  };
  fixture.ports = ports;
  let releaseQuestion!: (id: string) => void;
  const published = new Promise<string>((resolve) => {
    releaseQuestion = resolve;
  });
  const events: string[] = [];
  const refreshes = new Map<string, number>();
  const runtime = createWorkflowRuntime({
    nativeDialogue: ports,
    generate: async () => {
      throw new Error('second model runner forbidden');
    },
    onRuntimeEvent: (_session, event) => {
      if (
        event.type !== 'question_pending' ||
        !event.data.questionId.startsWith('workbench-execution:manual-arc:')
      )
        return;
      const key = event.data.questionId;
      events.push(key);
      refreshes.set(key, (refreshes.get(key) ?? 0) + 1);
      if (refreshes.get(key) === 2) releaseQuestion(key);
    },
  });
  const candidates = runtime.captureChapterRoleToolCandidates('discussion', 'manual-chapter');
  expect(candidates['chain-mutation'].some((tool) => tool.id === 'record_arc_audit')).toBe(true);
  const operation = manualChapterOperation(project, scenario);
  const parent = runtime.createSession({
    id: operation.sessionId,
    agentName: 'manual-chapter-author',
    projectPath: project,
    mode: 'discussion',
  });
  const capture = captureNativeOperation(
    {
      projectPath: project,
      roles: {
        'review-judge': {
          slot: 'review-judge',
          permissionMode: 'discussion',
          maxRounds: 30,
          toolCandidates: candidates['review-judge'],
        },
        'chain-mutation': {
          slot: 'writer-draft',
          permissionMode: 'discussion',
          maxRounds: 1,
          toolCandidates: candidates['chain-mutation'],
        },
      },
      runPlan: { planId: 'TEST CR7 original finite' },
    },
    () => ({ ceilingTokens: 8000000 }),
  );
  const request = {
    projectPath: project,
    actionId: scenario,
    episodeId: 'ep-two',
    chapterId: 'two',
    readContext: {
      version: 1 as const,
      hBoundary: 'whole-book-author-plan' as const,
      pov: 'author' as const,
    },
  };
  await captureNativeManualChapterAction(request, capture);
  const manual = await ports.prepareNativeManualChapter!({ request, capture });
  const oldScope = {
    taskId: operation.originalRequestId,
    goal: 'Only original episode grant',
    targets: [{ domain: 'derived' as const, id: 'ep-two' }],
    toolIds: ['record_episode_mentions'],
    termination: { kind: 'task' as const, taskId: operation.originalRequestId },
  };
  const proposal = await ports.requestNativeWorkbenchExecution!({
    projectPath: project,
    sessionId: parent.id,
    id: `manual-start:${scenario}`,
    text: 'TEST exact original episode question',
    scope: oldScope,
    expectedRevision: 0,
  });
  await ports.answerNativeWorkbenchExecution!({
    projectPath: project,
    sessionId: parent.id,
    id: 'TEST-old-episode-answer',
    questionId: proposal.question!.id,
    text: 'TEST author accepts original episode only',
    allow: true,
    scope: oldScope,
    expectedRevision: proposal.revision,
  });
  const oldGrant = await runtime.refreshWorkbenchAuthority(parent.id);
  expect(oldGrant.grant?.scope).toEqual(oldScope);
  await expect(
    ports.assertNativeWorkbenchEffect!({
      projectPath: project,
      sessionId: parent.id,
      originalRequestId: operation.originalRequestId,
      effect: {
        taskId: operation.originalRequestId,
        toolId: 'record_arc_audit',
        targets: [{ domain: 'derived', id: audit.arcRef }],
      },
    }),
  ).rejects.toThrow();
  const read = await ports.readNativeReadContext!({
    source: 'manual',
    projectPath: project,
    sessionId: parent.id,
    author: manual.author,
    episodeId: 'ep-two',
  });
  if (read.status !== 'qualified') throw new Error(JSON.stringify(read));
  const validator = await ports.createNativeChapterSourceValidator({
    projectPath: project,
    operation,
  });
  await runtime.prepareChapterOperation(
    parent.id,
    { chapter_brief_input: { episodeId: 'ep-two' } },
    {
      manual: manual.author,
      basis: manual.basis,
      abort: stop.signal,
      readContext: read.context,
      validateSource: () => validator.validateSource(),
    },
  );
  setExecuteToolFn((toolId, params, ctx) =>
    handleToolExecute({ toolId, params: params as Record<string, unknown>, ...ctx }),
  );
  const child = await runtime.runAgentWithExplicitSystem(
    parent.id,
    'arc-audit-agent',
    {
      arcContext: 'TEST exact original volume span',
      priorSummaries: 'No historical qualification',
      requirement: 'TEST read both original chapters',
    },
    {
      allowedTools: ['read_chapters'],
      maxRounds: 30,
      abort: stop.signal,
      arcAudit: { auditKind: 'closure', arcRef: audit.arcRef, arcKind: 'volume', span: audit.span },
    },
  );
  expect(child.terminal?.status, JSON.stringify(child)).toBe('completed');
  if (!child.nativeArcLocator) throw new Error('real native Arc locator absent');
  expect(readNativeCompletedArcAudit(child.nativeArcLocator).result).toEqual(audit);
  expect(sequence).toBe(2);
  const params = {
    auditKind: 'closure' as const,
    result: scenario === 'foreign' ? { ...audit, arcRef: 'foreign-arc' } : audit,
    nativeCompletedInput: child.nativeArcLocator,
  };
  const tool = registry.get('record_arc_audit')!;
  let writer = 0,
    settled = false;
  const execute = (
    nativeOccurrence: import('@closure/shared-contracts').PiNativeOccurrenceContext,
  ) => {
    writer++;
    return executeChainToolCall({
      tool,
      toolId: 'record_arc_audit',
      params,
      ctx: { sessionId: parent.id, projectPath: project!, abort: stop!.signal, nativeOccurrence },
      grant: { workflowId: 'chapter-chain', stage: 'arc-audit' },
    });
  };
  const work =
    scenario === 'old-grant'
      ? host.ports.runNativeOperationTool!(
          {
            operation,
            role: 'chain-mutation',
            toolId: 'record_arc_audit',
            invocationKey: 'TEST-old-grant-publication',
            params,
            validateSource: () => validator.validateSource(),
          },
          execute,
        )
      : runtime.runChapterArcAuditAction(parent.id, params, execute);
  nativeBodies.push(work);
  nativePending.add(work);
  void work.then(
    () => nativePending.delete(work),
    () => nativePending.delete(work),
  );
  void work.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  // Observe rejection immediately too; an intentionally blocked pending native
  // operation remains an owned original promise until this case settles it.
  const outcome = work.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  let fresh: WorkbenchAuthority | undefined;
  let observedError: string | undefined;
  if (scenario === 'foreign' || scenario === 'old-grant') {
    const failed = await outcome;
    expect('error' in failed).toBe(true);
    expect(events).toEqual([]);
    observedError = String('error' in failed ? failed.error : '');
    expect(observedError).toContain(
      scenario === 'foreign' ? 'publication-target-mismatch' : 'workbench-scope-exceeded',
    );
  } else {
    const fullId = await Promise.race([
      published,
      work.then(() => {
        throw new Error('publication completed without a fresh author question');
      }),
    ]);
    fresh = await ports.readNativeWorkbench!({ projectPath: project, sessionId: parent.id });
    expect(fresh?.question?.id).toBe(fullId.slice('workbench-execution:'.length));
    expect(fresh?.question?.proposedScope).toMatchObject({
      targets: [{ domain: 'derived', id: audit.arcRef }],
      toolIds: ['record_arc_audit'],
      taskId: operation.originalRequestId,
    });
    expect(fresh?.grant?.scope).toEqual(oldScope);
    expect(fresh?.grant?.revokedAtMs).toBeDefined();
    expect(writer).toBe(0);
    expect(settled).toBe(false);
    if (scenario === 'unanswered')
      stop.abort(new DOMException('TEST author left without answering', 'AbortError'));
    else {
      if (scenario === 'source-change')
        writeFileSync(path.join(project, 'chapters/two.md'), 'TEST manual changed  TWO');
      await ports.answerNativeWorkbenchExecution!({
        projectPath: project,
        sessionId: parent.id,
        id: 'TEST-fresh-arc-answer',
        questionId: fresh!.question!.id,
        text:
          scenario === 'decline'
            ? 'TEST author declines'
            : 'TEST author explicitly accepts exact Arc',
        allow: scenario !== 'decline',
        scope: scenario === 'decline' ? undefined : fresh!.question!.proposedScope,
        expectedRevision: fresh!.revision,
      });
      await runtime.refreshWorkbenchAuthority(parent.id);
      runtime.resolveQuestion(parent.id, fullId, {
        kind: 'write',
        text: scenario === 'decline' ? 'Decline' : 'Accept exact Arc',
      });
    }
    const completed = await outcome;
    if (scenario === 'allow') {
      expect('value' in completed, JSON.stringify(completed)).toBe(true);
      if ('value' in completed)
        expect(completed.value.metadata).toMatchObject({ recorded: true, qualified: true });
      expect(writer).toBe(1);
      expect(listLatestArcSummaries(registered.projectId)[0].qualification.status).toBe('current');
      const granted = await ports.readNativeWorkbench!({
        projectPath: project,
        sessionId: parent.id,
      });
      expect(granted?.grant?.scope.toolIds).toEqual(['record_arc_audit']);
      expect(granted?.grant?.questionId).not.toBe(oldGrant.grant?.questionId);
    } else {
      expect('error' in completed).toBe(true);
      expect(writer).toBe(0);
      observedError = String('error' in completed ? completed.error : '');
      if (scenario === 'decline')
        expect(observedError).toContain('native-manual-arc-fresh-author-answer-required');
      else if (scenario === 'unanswered')
        expect('error' in completed ? completed.error : undefined).toMatchObject({
          name: 'AbortError',
          message: 'TEST author left without answering',
        });
      else expect(observedError).toContain('read-context-checkpoint-scope-changed');
    }
  }
  expect(runtime.getSession(parent.id)?.pendingQuestions ?? []).toEqual([]);
  const saved = getDb()
    .prepare('SELECT count(*) AS n FROM closure_arc_summary WHERE project_id=?')
    .get(registered.projectId) as { n: number };
  expect(saved.n).toBe(scenario === 'allow' ? 1 : 0);
  expect(readFileSync(path.join(project, 'project.yaml'))).toEqual(originalYaml);
  expect(oldGrant.grant?.scope).toEqual(oldScope);
  writeFileSync(
    path.join(fixture.root, 'CR7-RESULT.json'),
    JSON.stringify(
      {
        scenario,
        manual: manual.author,
        child,
        oldGrant,
        fresh,
        writer,
        settled,
        events,
        observedError,
        rows: saved,
        http,
        syntheticCost: 'TEST/local only',
        ordinaryManualChainNotReplayed: true,
      },
      null,
      2,
    ),
  );
}
it('CR7 exact fresh author answer publishes only the real manual Arc target', () =>
  retain(run('allow')));
it('CR7 decline does not publish or upgrade the old episode grant', () => retain(run('decline')));
it('CR7 no fresh answer remains pending until actual author Stop and never publishes', () =>
  retain(run('unanswered')));
it('CR7 foreign arcRef is rejected before a new question or writer', () => retain(run('foreign')));
it('CR7 the actual old episode grant cannot publish an Arc record', () => retain(run('old-grant')));
it('CR7 original source change during the fresh author question prevents publication', () =>
  retain(run('source-change')));
