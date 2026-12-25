// Original producer, real native HTTP input, original SQLite publication and closed-host read.
import { afterAll, expect, it, vi } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  ArcAuditResult,
  ModelConfig,
  NativeDialoguePorts,
  PiNativeCompletedArcAuditLocator,
  PiNativeChildResult,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
const fixture = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const paths = process.getBuiltinModule('node:path');
  const parent = process.env.NATIVE_ARC_TEST_ROOT ?? process.getBuiltinModule('node:os').tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(paths.join(parent, 'native-arc-completion-'));
  return {
    root,
    config: undefined as ModelConfig | undefined,
    ports: {} as NativeDialoguePorts,
    bookend: undefined as
      | ((
          input: Parameters<ClosureDialogueHost['captureOriginalRequestBookendQueued']>[0],
        ) => ReturnType<ClosureDialogueHost['captureOriginalRequestBookendQueued']>)
      | undefined,
  };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => fixture.root };
  return { ...redirected, default: redirected };
});
vi.mock('@closure/shell-core/core/nativeDialoguePorts', async (original) => ({
  ...(await original<typeof import('@closure/shell-core/core/nativeDialoguePorts')>()),
  captureNativeOriginalRequestBookendForProject: async (
    input: Parameters<ClosureDialogueHost['captureOriginalRequestBookendQueued']>[0],
  ) => {
    if (fixture.bookend) return fixture.bookend(input);
    throw new Error('native-original-request-live-owner-unavailable');
  },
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
    if (fixture.bookend) return fixture.bookend(input);
    throw new Error('native-original-request-live-owner-unavailable');
  },
  captureResearchToolParentForProject: () => {
    throw new Error('TEST fixture never captures browser research parent');
  },
}));
// Existing composition-fixture Git adapter: this suite claims no Git/checkpoint acceptance.
vi.mock('@closure/storage-engine/fs/gitOperations', () => ({
  isGitRepo: async () => true,
  initRepo: async () => undefined,
  statusCount: async () => 1,
  createNode: async () => ({ oid: '1'.repeat(40) }),
}));
vi.mock('electron', () => ({
  app: { getPath: () => fixture.root, isPackaged: false },
  ipcMain: { handle: () => undefined },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
}));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('TEST fixture never encrypts credentials');
  },
  decrypt: () => {
    throw new Error('TEST fixture never decrypts credentials');
  },
}));

import {
  createWorkflowRuntime,
  registerBuiltinTools,
  setExecuteToolFn,
  installGatewayServices,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
  __clearGatewayServicesForTest,
  setTaskSlotResolver,
} from '@closure/desktop-agent';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { arcSummaryHistoryProjection } from '@closure/storage-engine/db/arcSummaryQualification';
import { listLatestArcSummaries, readArcSummary } from '../../main/db/arcSummaryRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { handleToolExecute } from '../../main/ipc/toolExecution';
import { runArcAuditPostSettle } from '../../../../agent/src/tool/writeChapter/arcAuditPostSettle';
import { createNativeChapterOperation } from '../../../../agent/src/nodes/native-chapter-operation';
import { runWithChainNodeScope } from '../../../../agent/src/runtime/chainNodeScope';
import { closeDb as closeAgentDb } from '../../../../agent/src/agent/persistence';
import { createNativeChapterSourceValidator } from '../../main/runtime/nativeChapterSourceReceipt';
import { withNativeReadonlySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot';
import {
  qualifyNativeOriginalAnswer,
  qualifyNativeOriginalConsumedSystem,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';
import {
  assertNativeArcPublicationTarget,
  captureNativeArcRecipe,
  readNativeCompletedArcAudit,
} from '../../main/runtime/piDurable/nativeArcCompletion';
import { chapterReadHandler } from '../../main/ipc/toolHandlers/chapterHandlers';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import {
  assertNativeOperationToolsSettledInTx,
  NATIVE_TOOL_PRODUCER_REVISION,
  nativeSourceHash,
} from '../../main/runtime/piDurable/nativeOperationTool';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import {
  queryArcSummaryHandler,
  recordArcAuditHandler,
} from '../../main/ipc/toolHandlers/arcLedgerHandlers';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  captureNativeOrdinarySource,
  readNativeOrdinarySource,
} from '../../main/runtime/piDurable/nativeOrdinarySource';
import { sourceLifecycleReadPort, resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';

const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const ref = { keyId: 'arc-test-http', modelId: 'TEST-arc-read' };
const readChapter: PiNativeToolSpec = {
  id: 'chapter_read',
  description: 'Read the actual original chapter',
  parametersJson: {
    type: 'object',
    properties: { chapterId: { type: 'string' } },
    required: ['chapterId'],
    additionalProperties: false,
  },
  manifestRevision: 'TEST-arc-original-chapter-read-v1',
};
const audit: ArcAuditResult = {
  arcRef: 'test-arc',
  arcKind: 'volume',
  span: { fromEpisodeIndex: 0, toEpisodeIndex: 1 },
  findings: [],
  degraded: false,
  arcSummary: {
    synopsis: 'TEST synthetic audit; no semantic understanding claim',
    lineSections: [],
    characterArcs: [],
    openThreads: [],
  },
};
const chapterText = {
  one: 'TEST original chapter ONE unique-delivered-source-1',
  two: 'TEST original chapter TWO unique-delivered-source-2',
};
let host: ClosureDialogueHost | undefined;
let server: Server | undefined;
let project: string | undefined;
const rows: Record<string, unknown>[] = [];
const actualBodies: Promise<void>[] = [];
const pendingBodies = new Set<Promise<void>>();
const ownedStops = new Set<AbortController>();
const ownedAbort = () => {
  const controller = new AbortController();
  ownedStops.add(controller);
  return controller;
};
const retainBody = (body: Promise<void>) => {
  actualBodies.push(body);
  pendingBodies.add(body);
  void body.then(
    () => pendingBodies.delete(body),
    () => pendingBodies.delete(body),
  );
  return body;
};
const peerFailures: string[] = [];
const corruptionKinds = [
  'system-changed',
  'task-omitted',
  'prompt-order',
  'native-prepared-changed',
] as const;
let corruptNext: (typeof corruptionKinds)[number] | undefined;
const wireRefusals: string[] = [];
const originalRecord = PiGatewayServices.prototype.recordArcHttpInput;
vi.spyOn(PiGatewayServices.prototype, 'recordArcHttpInput').mockImplementation(async function (
  this: PiGatewayServices,
  witness,
  protocol,
  body,
  prepared,
) {
  const mode = corruptNext;
  corruptNext = undefined;
  if (mode) {
    const raw = JSON.parse(body) as { messages: { role: string; content?: unknown }[] };
    if (mode === 'system-changed')
      raw.messages.find((m) => m.role === 'system')!.content = 'TEST foreign system';
    else if (mode === 'task-omitted') raw.messages = raw.messages.filter((m) => m.role !== 'user');
    else if (mode === 'prompt-order') raw.messages.reverse();
    else prepared = { ...prepared, messages: [] };
    return originalRecord.call(this, witness, protocol, JSON.stringify(raw), prepared);
  }
  return originalRecord.call(this, witness, protocol, body, prepared);
});
let finalFixture:
  | {
      first: PiNativeCompletedArcAuditLocator;
      second: PiNativeCompletedArcAuditLocator;
      partial: PiNativeCompletedArcAuditLocator;
      registryId: string;
      foreignOperation: import('@closure/shared-contracts').PiNativeOperationRef;
      roleRefusals: import('@closure/shared-contracts').PiNativeChildResult[];
      originalYaml: Buffer;
      reopen: () => Promise<ClosureDialogueHost>;
      replacements: import('@closure/shared-contracts').PiNativeChildResult[];
      wrongTargetRefused: boolean;
      parentSessionId: string;
      childSessionId: string;
      candidates: PiNativeToolSpec[];
      setPartial: (value: boolean) => void;
    }
  | undefined;
const owned = () => {
  if (!finalFixture || !project) throw new Error('original positive fixture did not complete');
  return finalFixture;
};

async function closeFixture() {
  try {
    if (host) await host.close();
  } finally {
    host = undefined;
    fixture.bookend = undefined;
    try {
      if (server)
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => (error ? reject(error) : resolve())),
        );
    } finally {
      server = undefined;
      closeDb();
      setExecuteToolFn(undefined);
      __clearGatewayServicesForTest();
      setTaskSlotResolver(undefined);
      if (project) {
        closeAgentDb(project);
        revokePath(project);
        revokePath(path.join(fixture.root, 'foreign-work'));
      }
    }
  }
  writeFileSync(
    path.join(fixture.root, 'HTTP-FINAL.json'),
    JSON.stringify({ rows, failures: peerFailures }, null, 2),
  );
}
afterAll(async () => {
  if (pendingBodies.size)
    for (const controller of ownedStops)
      controller.abort(new DOMException('TEST fixture cleanup', 'AbortError'));
  const producers = await Promise.allSettled(actualBodies);
  await closeFixture();
  vi.restoreAllMocks();
  const failures = producers.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  if (failures.length)
    throw new AggregateError(failures, 'actual Arc test body failed before resource joins');
  expect(peerFailures).toEqual([]);
  expect(
    rows.every((row) => row.requestComplete && row.responseFinished && row.earlyClose !== true),
  ).toBe(true);
});

async function checkFinalAuthorAwait(
  readInput: Parameters<NonNullable<NativeDialoguePorts['readNativeReadContext']>>[0],
  readContext: NonNullable<Parameters<typeof queryArcSummaryHandler>[0]['readContext']>,
  sessionId: string,
) {
  let validations = 0,
    change = false;
  const abort = ownedAbort();
  const query = () =>
    queryArcSummaryHandler({
      params: { arcRef: audit.arcRef },
      projectDir: project!,
      sessionId,
      abort: abort.signal,
      readContext,
      validateReadContext: async () => {
        const actual = await host!.ports.readNativeReadContext!(readInput);
        expect(actual.status, JSON.stringify(actual)).toBe('qualified');
        if (actual.status === 'qualified') expect(actual.context).toEqual(readContext);
        if (++validations === 5 && change) {
          const file = path.join(project!, 'chapters/one.md');
          copyFileSync(file, file + '.before-final-await');
          writeFileSync(file, chapterText.one.replace('ONE', 'NEW'));
        }
      },
    });
  const before = await query();
  expect(validations, JSON.stringify(before)).toBe(5);
  expect(before.metadata).toMatchObject({ qualified: true, count: 1 });
  validations = 0;
  change = true;
  const after = await query();
  expect(validations, JSON.stringify(after)).toBe(5);
  expect(after.metadata).toMatchObject({ qualified: false, count: 0, historyCount: 1 });
  expect(after.output).not.toContain('原生完成输入与当前物理来源已核验');
  expect(
    (after.metadata?.auditHistory as { qualification: { status: string } }[])[0].qualification
      .status,
  ).toBe('unverified');
  writeFileSync(
    path.join(fixture.root, 'FINAL-AWAIT-RESULT.json'),
    JSON.stringify({ before, after, validations }, null, 2),
  );
}

async function runOriginalArcScenario(
  checkWire = false,
  finalAuthorAwait = false,
  carrier?: string,
  unitClosure = false,
) {
  mkdirSync(fixture.root, { recursive: true });
  project = path.join(fixture.root, 'registered-work');
  mkdirSync(path.join(project, 'chapters'), { recursive: true });
  allowPath(project);
  const doc = createEmptyProjectDocument('TEST original Arc protocol', 'novel');
  const activeArcRef = unitClosure ? 'test-unit-arc' : 'test-arc';
  const activeArcKind = unitClosure ? ('unit' as const) : ('volume' as const);
  const activeAudit: ArcAuditResult = unitClosure
    ? {
        arcRef: activeArcRef,
        arcKind: 'unit',
        span: { fromEpisodeIndex: 0, toEpisodeIndex: 1 },
        findings: [],
        degraded: false,
      }
    : audit;
  const beats = [
    {
      id: 'manual-plan',
      episodeId: 'ep-one',
      episodeIndex: 0,
      arcRef: activeArcRef,
      arcKind: activeArcKind,
      action: 'advance' as const,
      note: 'TEST authored plan retained',
    },
    {
      id: 'manual-close',
      episodeId: 'ep-two',
      episodeIndex: 1,
      arcRef: activeArcRef,
      arcKind: activeArcKind,
      action: 'close' as const,
      note: 'TEST close',
      grounding: 'TEST authored ending',
    },
  ];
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
        sections: [{ id: `${id}-section`, sort_order: 0, content_file: `chapters/${id}.md` }],
      })),
    },
    arc_registry: { beats, version: 1 },
  });
  saveProject(project, doc);
  for (const [id, text] of Object.entries(chapterText))
    writeFileSync(path.join(project, 'chapters', `${id}.md`), text);
  const registry = ensureProject({
    name: doc.meta.name,
    type: 'novel',
    path: project,
    localFingerprint: project,
  });
  doc.meta.project_id = registry.projectId;
  saveProject(project, doc);
  const originalYaml = readFileSync(path.join(project, 'project.yaml'));
  let sequence = 0,
    finished = 0;
  const failures = peerFailures;
  let partial = false;
  const choices = [
    {
      episodeId: 'ep-two',
      selection: {
        version: 1 as const,
        hBoundary: 'whole-book-author-plan' as const,
        pov: 'author' as const,
      },
    },
  ];
  const scriptedReply = (messages: { role: string; content: unknown }[]) => {
    const system = messages.find((m) => m.role === 'system')?.content;
    if (typeof system !== 'string')
      throw new Error('TEST script requires the actual text SYSTEM input');
    const tools = messages.filter((m) => m.role === 'tool');
    let call: { name: string; args: Record<string, unknown> } | undefined;
    let content = 'TEST plan';
    if (system.includes('TEST ordinary author')) {
      if (!tools.length)
        call = {
          name: 'ask_author',
          args: {
            question: 'TEST choose whole-book author reference',
            readContextChoices: choices,
          },
        };
      else if (tools.length === 1)
        call = {
          name: 'workbench_request_execution',
          args: {
            id: 'TEST-publish-grant',
            text: 'TEST author permits exact derived Arc publication',
            expectedRevision: 0,
            scope: {
              taskId: requestId,
              goal: 'TEST original Arc audit',
              targets: [{ domain: 'derived', id: activeArcRef }],
              toolIds: ['record_arc_audit'],
              termination: { kind: 'task', taskId: requestId },
            },
          },
        };
      else if (tools.length === 2) call = { name: 'write_chapter', args: { episodeId: 'ep-two' } };
      else content = 'TEST original author completed';
    } else if (system.includes('TEST answer replacement'))
      content = system.includes('replacement B')
        ? 'TEST synthetic changed answer B'
        : JSON.stringify(activeAudit);
    else if (!system.includes('TEST native plan')) {
      if (!tools.length)
        call = { name: 'read_chapters', args: { mode: 'full_text', chapterId: 'one' } };
      else if (tools.length === 1 && !partial)
        call = { name: 'read_chapters', args: { mode: 'full_text', chapterId: 'two' } };
      else content = JSON.stringify(activeAudit);
    }
    return { call, content };
  };
  server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks);
      const n = ++sequence;
      const body = JSON.parse(raw.toString()) as {
        model: string;
        stream: boolean;
        messages: { role: string; content: string; tool_call_id?: string }[];
      };
      writeFileSync(path.join(fixture.root, `HTTP-${n}.request.bin`), raw);
      const fact: Record<string, unknown> = {
        sequence: n,
        requestSha256: sha(raw),
        requestComplete: request.complete,
        responseFinished: false,
        model: body.model,
        stream: body.stream,
      };
      rows.push(fact);
      if (
        request.method !== 'POST' ||
        request.url !== '/v1/chat/completions' ||
        body.model !== ref.modelId ||
        body.stream !== false ||
        n > 20
      )
        throw new Error(`unexpected TEST request ${n}`);
      const { call, content } = scriptedReply(body.messages);
      const payload = JSON.stringify({
        id: `TEST-${n}`,
        object: 'chat.completion',
        model: ref.modelId,
        choices: [
          {
            index: 0,
            message: call
              ? {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: `TEST-call-${n}`,
                      type: 'function',
                      function: { name: call.name, arguments: JSON.stringify(call.args) },
                    },
                  ],
                }
              : { role: 'assistant', content },
            finish_reason: call ? 'tool_calls' : 'stop',
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 7, total_tokens: 11 },
      });
      writeFileSync(path.join(fixture.root, `HTTP-${n}.response.bin`), payload);
      Object.assign(fact, {
        responseSha256: sha(payload),
        usage: { label: 'TEST/local synthetic cost', totalTokens: 11 },
      });
      response.once('finish', () => {
        finished++;
        fact.responseFinished = true;
      });
      response.once('close', () => {
        fact.responseClosed = true;
        fact.earlyClose = !response.writableFinished;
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
  if (!address || typeof address === 'string') throw new Error('TEST peer missing address');
  fixture.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'Public TEST peer',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'public-TEST',
        streamingDisabled: true,
        models: [{ id: ref.modelId, alias: 'TEST Arc', capability: 'text', enabled: true }],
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
  const gateway = createGatewayModels(
    carrier === undefined
      ? {}
      : {
          gatewayDispatch: async ({ payload, native }) => {
            // Controlled provider response only. Native admission/author CAS/tools/SQLite
            // remain real; this branch makes no HTTP or physical-input qualification claim.
            const messages = payload.request.messages;
            const { call, content } = scriptedReply(messages);
            const system = messages.find((message) => message.role === 'system')?.content;
            const isArc =
              typeof system === 'string' &&
              !system.includes('TEST ordinary author') &&
              !system.includes('TEST native plan');
            const api = isArc
              ? carrier === 'missing'
                ? undefined
                : carrier
              : 'openai-completions';
            const id = `TEST-carrier-${++sequence}`;
            const message = {
              role: 'assistant' as const,
              api,
              provider: ref.keyId,
              model: ref.modelId,
              content: call
                ? [{ type: 'toolCall' as const, id, name: call.name, arguments: call.args }]
                : [{ type: 'text' as const, text: content }],
              usage: {
                input: 4,
                output: 7,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 11,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: call ? ('toolUse' as const) : ('stop' as const),
              timestamp: Date.now(),
            };
            // Intentionally malformed missing API is an external-response negative.
            native.onMessage?.(message as Parameters<NonNullable<typeof native.onMessage>>[0]);
            return {
              model: ref.modelId,
              text: call ? '' : content,
              ...(call
                ? { toolCalls: [{ id, name: call.name, arguments: JSON.stringify(call.args) }] }
                : {}),
              finishReason: call ? 'tool_use' : 'stop',
              usage: { promptTokens: 4, completionTokens: 7, totalTokens: 11 },
            };
          },
        },
  );
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'TEST/private HTTP provider contract',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const identity = resolveProjectWorkIdentity(project);
  if (!identity.ok) throw new Error(identity.errorKind);
  host = await openClosureDialogueHost({
    projectPath: project,
    gateway,
    log: (text) =>
      writeFileSync(path.join(fixture.root, 'ACTUAL-HOOKS.log'), text + '\n', { flag: 'a' }),
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkbenchIdentity: () => identity.identity,
    resolveWorkIdentity: () => identity.identity,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 8000000 }) },
  });
  fixture.ports = host.ports;
  fixture.bookend = (input) => {
    if (!host) throw new Error('native-original-request-live-owner-unavailable');
    return host.captureOriginalRequestBookendQueued(input);
  };
  const abort = ownedAbort();
  const requestId = 'TEST-original-author-request';
  let lines: string[] = [];
  let first: PiNativeCompletedArcAuditLocator | undefined;
  let second: PiNativeCompletedArcAuditLocator | undefined;
  let incomplete: PiNativeCompletedArcAuditLocator | undefined;
  const replacements: import('@closure/shared-contracts').PiNativeChildResult[] = [];
  const roleRefusals: import('@closure/shared-contracts').PiNativeChildResult[] = [];
  let wrongTargetRefused = false;
  const results: unknown[] = [];
  let locator: PiNativeCompletedArcAuditLocator | undefined;
  let carrierResult: PiNativeChildResult | undefined;
  let carrierInput: Parameters<ClosureDialogueHost['ports']['runNativeChild']>[0] | undefined;
  const originalRunChild = host.ports.runNativeChild;
  const ports = {
    ...host.ports,
    createNativeChapterSourceValidator: async (
      input: Parameters<NonNullable<NativeDialoguePorts['createNativeChapterSourceValidator']>>[0],
    ) =>
      createNativeChapterSourceValidator({
        ...input,
        readOriginalSourceRevisions: host!.ports.readNativeOperationSourceRevisions!,
        readReceipts: host!.ports.readNativeOperationSourceReceipts!,
      }),
    runNativeChild: async (...args: Parameters<typeof originalRunChild>) => {
      const result = await originalRunChild(...args);
      results.push(result);
      if (args[0].arcAudit) {
        carrierResult = result;
        carrierInput = args[0];
      }
      if (result.status === 'completed' && result.arcAuditLocator) locator = result.arcAuditLocator;
      return result;
    },
  };
  // Same actual port body; capture only the locator returned by the native owner.
  fixture.ports = ports;
  const actualRuntime = createWorkflowRuntime({
    nativeDialogue: ports,
    generate: async () => {
      throw new Error('second runner forbidden');
    },
  });
  const candidates = actualRuntime.captureChapterRoleToolCandidates('execution');
  const unitChapterSpec = candidates['review-judge'].find(
    (tool) => tool.id === 'read_chapters' || tool.id === 'chapter_read',
  );
  const reviewJudgeCandidates =
    unitClosure && unitChapterSpec ? [unitChapterSpec] : candidates['review-judge'];
  const capture = captureNativeOperation(
    {
      projectPath: project,
      roles: {
        'plan-review': {
          slot: 'plan-review',
          maxOutputTokens: 512,
          toolCandidates: [],
          permissionMode: 'suggest',
          maxRounds: 1,
        },
        'review-judge': {
          slot: 'review-judge',
          maxOutputTokens: 512,
          toolCandidates: reviewJudgeCandidates,
          permissionMode: 'readonly',
          maxRounds: 30,
        },
        'chain-mutation': {
          slot: 'review-judge',
          maxOutputTokens: 512,
          toolCandidates: candidates['chain-mutation'],
          permissionMode: 'execution',
          maxRounds: 1,
        },
      },
      runPlan: { planId: 'TEST-original-finite' },
    },
    () => ({ ceilingTokens: 8000000 }),
  );
  captureNativeOrdinarySource(capture, project);
  const actualSession = actualRuntime.createSession({
    agentName: 'formal-author',
    projectPath: project,
    mode: 'suggest',
  });
  setExecuteToolFn(async (id, args, ctx) => {
    const result = await handleToolExecute({
      toolId: id,
      params: args as Record<string, unknown>,
      ...ctx,
    });
    results.push({ tool: id, result });
    return result;
  });
  const parent = await host.ports.runNativeTurn(
    {
      projectPath: project,
      sessionId: actualSession.id,
      requestId,
      modelRef: ref,
      systemPrompt: 'TEST ordinary author',
      userContent: 'TEST author asks for original Arc post-settle audit',
      operationCapture: capture,
      tools: [
        {
          id: 'workbench_request_execution',
          description: 'TEST exact author grant',
          parametersJson: { type: 'object' },
        },
        {
          id: 'ask_author',
          description: 'TEST author scope question',
          parametersJson: { type: 'object' },
        },
        {
          id: 'write_chapter',
          description: 'TEST chapter operation',
          parametersJson: { type: 'object' },
        },
      ],
      permissionMode: 'suggest',
      maxRounds: 4,
      abort: abort.signal,
      onEvent: (event) => results.push({ parentEvent: event }),
    },
    async (call) => {
      const occurrence = {
        kind: 'live-tool' as const,
        sourceMessageId: call.sourceMessageId!,
        callIndex: call.callIndex!,
        callId: call.callId,
        toolName: call.toolName,
      };
      const operation = {
        projectPath: project!,
        sessionId: actualSession.id,
        originalRequestId: requestId,
      };
      if (call.toolName === 'ask_author') {
        const question = await host!.ports.publishNativeReadContextQuestion!({
          operation,
          toolOccurrence: occurrence,
          params: call.args,
          questionId: 'TEST-author-scope',
          choices,
        });
        await host!.ports.answerNativeReadContextQuestion!({
          projectPath: project!,
          sessionId: actualSession.id,
          ref: question.ref,
          answer: { kind: 'candidate', index: 0, text: question.candidates[0].headline },
        });
        return {
          output: 'TEST author chose whole-book author reference',
          metadata: {
            authorAnswer: { kind: 'candidate', index: 0, text: question.candidates[0].headline },
          },
        };
      }
      if (call.toolName === 'workbench_request_execution') {
        await host!.ports.requestNativeWorkbenchExecution!({
          ...(call.args as Parameters<
            NonNullable<NativeDialoguePorts['requestNativeWorkbenchExecution']>
          >[0]),
          projectPath: project!,
          sessionId: actualSession.id,
        });
        const proposed = await host!.ports.readNativeWorkbench!({
          projectPath: project!,
          sessionId: actualSession.id,
        });
        if (!proposed?.question) throw new Error('TEST native grant not actually published');
        await host!.ports.answerNativeWorkbenchExecution!({
          projectPath: project!,
          sessionId: actualSession.id,
          id: 'TEST-author-grant-answer',
          questionId: 'TEST-publish-grant',
          allow: true,
          text: 'TEST author accepts exactly proposed publication',
          scope: proposed.question.proposedScope,
          expectedRevision: proposed.revision,
        });
        await actualRuntime.refreshWorkbenchAuthority(actualSession.id);
        return { output: 'TEST author accepted the exact native publication grant' };
      }
      const readInput = {
        source: 'ordinary' as const,
        projectPath: project!,
        sessionId: actualSession.id,
        originalRequestId: requestId,
        episodeId: 'ep-two',
        toolOccurrence: occurrence,
      };
      const selected = await host!.ports.readNativeReadContext!(readInput);
      if (selected.status !== 'qualified') throw new Error(JSON.stringify(selected));
      const control = {
        original: {
          sessionId: actualSession.id,
          originalRequestId: requestId,
          toolOccurrence: occurrence,
        },
        abort: abort.signal,
        readContext: selected.context,
        basis: readNativeOrdinarySource(capture, project!)!,
      };
      const artifacts: Record<string, unknown> = { chapter_brief_input: { episodeId: 'ep-two' } };
      const native = createNativeChapterOperation({
        ports,
        projectPath: project!,
        parentSessionId: actualSession.id,
        control,
        artifacts,
        resuming: false,
      });
      await runWithChainNodeScope(
        {
          projectPath: project!,
          parentSessionId: actualSession.id,
          chainNodeId: 'brief-reviewer-node',
          nativeExecution: {
            runId: native.executionKey,
            nodeId: 'brief-reviewer-node',
            attempt: 1,
          },
        },
        false,
        () =>
          native.generate(
            [{ id: 'TEST-plan', role: 'user', content: 'TEST chapter plan', createdAt: 1 }],
            'TEST native plan',
            [],
            abort.signal,
            {
              taskType: 'plan-review',
              invocation: {
                key: 'node:brief-reviewer-node:brief-reviewer-agent:revision:0',
                attempt: 1,
              },
            },
          ),
      );
      await actualRuntime.prepareChapterOperation(actualSession.id, artifacts, control);
      const refusedInput = {
        projectPath: project!,
        childSessionId: 'TEST-refused-role',
        parentSessionId: actualSession.id,
        requestId: 'TEST-refused-role',
        role: 'director-agent',
        systemPrompt: 'TEST invalid role',
        taskPrompt: 'TEST invalid role',
        arcAudit: {
          auditKind: 'closure' as const,
          arcRef: activeArcRef,
          arcKind: activeArcKind,
          span: activeAudit.span,
        },
        operation: {
          ref: native.operation!,
          role: 'review-judge',
          source: 'chapter-chain' as const,
          invocationKey: 'TEST-refused-role',
          attempt: 1,
        },
        tools: [],
        toolCandidates: candidates['review-judge'],
        resolveTools: () => [],
        permissionMode: 'readonly',
        maxRounds: 30,
        abort: abort.signal,
      };
      roleRefusals.push(
        await host!.ports.runNativeChild(refusedInput, async () => {
          throw new Error('foreign role must not dispatch');
        }),
      );
      roleRefusals.push(
        await host!.ports.runNativeChild(
          {
            ...refusedInput,
            role: 'arc-audit-agent',
            sourceRevisions: { 'closure.arc-audit-recipe': '{}' },
          },
          async () => {
            throw new Error('caller recipe must not dispatch');
          },
        ),
      );
      if (unitClosure) {
        if (!unitChapterSpec) throw new Error('original chapter_read manifest missing');
        const unitChild = await ports.runNativeChild(
          {
            projectPath: project!,
            childSessionId: 'TEST-unit-closure-child',
            parentSessionId: actualSession.id,
            requestId: 'TEST-unit-closure-request',
            role: 'arc-audit-agent',
            systemPrompt: 'TEST unit closure audit',
            taskPrompt: 'TEST whole unit span audit',
            arcAudit: {
              auditKind: 'closure',
              arcRef: activeArcRef,
              arcKind: 'unit',
              span: activeAudit.span,
            },
            operation: {
              ref: native.operation!,
              role: 'review-judge',
              source: 'chapter-chain',
              invocationKey: 'TEST-unit-closure',
              attempt: 1,
            },
            tools: [unitChapterSpec],
            resolveTools: () => [unitChapterSpec],
            toolCandidates: reviewJudgeCandidates,
            permissionMode: 'readonly',
            maxRounds: 30,
            abort: abort.signal,
          },
          (childCall) =>
            chapterReadHandler({
              params: childCall.args as Record<string, unknown>,
              projectDir: project!,
              sessionId: 'TEST-unit-closure-child',
              abort: abort.signal,
            }),
        );
        expect(unitChild.status, JSON.stringify(unitChild)).toBe('completed');
        if (unitChild.status !== 'completed' || !unitChild.arcAuditLocator)
          throw new Error('unit closure locator unavailable');
        first = unitChild.arcAuditLocator;
        expect(readNativeCompletedArcAudit(first).result).toEqual(activeAudit);
        const unitSource = await createNativeChapterSourceValidator({
          projectPath: project!,
          operation: first.operation,
          readOriginalSourceRevisions: host!.ports.readNativeOperationSourceRevisions!,
          readReceipts: host!.ports.readNativeOperationSourceReceipts!,
        });
        const published = await host!.ports.runNativeOperationTool!(
          {
            operation: first.operation,
            role: 'chain-mutation',
            toolId: 'record_arc_audit',
            invocationKey: 'TEST-unit-closure-publish',
            params: { auditKind: 'closure', result: activeAudit, nativeCompletedInput: first },
            validateSource: unitSource.validateSource,
          },
          () =>
            recordArcAuditHandler({
              params: { auditKind: 'closure', result: activeAudit, nativeCompletedInput: first },
              projectDir: project!,
              sessionId: actualSession.id,
              abort: abort.signal,
            }),
        );
        expect(published.metadata, JSON.stringify(published)).toMatchObject({
          ok: true,
          recorded: true,
          qualified: true,
          arcRef: activeArcRef,
          auditKind: 'closure',
        });
        return { output: JSON.stringify(published.metadata) };
      }
      const postSettle = () =>
        runArcAuditPostSettle({
          summary: { status: 'completed', arcEmergenceBeats: [beats[1]] } as Parameters<
            typeof runArcAuditPostSettle
          >[0]['summary'],
          ctx: {
            sessionId: actualSession.id,
            projectPath: project!,
            abort: abort.signal,
            skillExecutor: actualRuntime,
            nativeTurnReference: { ...operation, toolOccurrence: occurrence },
            readContext: selected.context,
          },
          episodeId: 'ep-two',
          episodeOutlines: doc.episode_outlines,
          sceneGraph: undefined,
          outlinePhases: undefined,
        });
      lines = await postSettle();
      if (carrier !== undefined) return { output: JSON.stringify(lines) };
      first = locator;
      if (!first) throw new Error('first original Arc locator unavailable');
      expect(readNativeCompletedArcAudit(first).result).toEqual(activeAudit);
      if (finalAuthorAwait) {
        // The ordinary read context is qualified while its actual owner call is
        // still live, not by reopening it after the original input has settled.
        await checkFinalAuthorAwait(readInput, selected.context, actualSession.id);
        return { output: 'TEST exact final author-reference source race observed' };
      }
      second = first;
      if (checkWire)
        for (const mode of corruptionKinds) {
          const before = rows.length;
          corruptNext = mode;
          const diagnostics = await postSettle();
          expect(corruptNext).toBeUndefined();
          expect(rows.length).toBe(before);
          expect(diagnostics.join('\n')).toContain('本次未审');
          wireRefusals.push(mode);
        }
      let wrongWriterEntered = false;
      await expect(
        host!.ports.runNativeOperationTool!(
          {
            operation: second.operation,
            role: 'chain-mutation',
            toolId: 'record_arc_audit',
            invocationKey: 'TEST-wrong-derived-target',
            params: {
              auditKind: 'closure',
              result: { ...audit, arcRef: 'TEST-foreign-arc-target' },
              nativeCompletedInput: second,
            },
          },
          async () => {
            wrongWriterEntered = true;
            throw new Error('wrong derived target reached writer');
          },
        ),
      ).rejects.toThrow('native-arc-publication-target-mismatch');
      expect(wrongWriterEntered).toBe(false);
      wrongTargetRefused = true;

      partial = true;
      lines.push(...(await postSettle()));
      incomplete = locator;
      if (!incomplete || incomplete.conversationId === second.conversationId)
        throw new Error('partial original child did not settle');
      expect(() => readNativeCompletedArcAudit(incomplete!)).toThrow('whole-span-incomplete');
      const retained = await host!.ports.readNativeOperationSourceReceipts!({
        operation: second.operation,
      });
      expect(
        retained
          .filter((r) => r.kind === 'native-chapter-source-read')
          .map((r) => r.read.chapterId),
      ).toEqual(expect.arrayContaining(['one', 'two']));
      locator = second;
      return { output: JSON.stringify(lines) };
    },
  );
  writeFileSync(
    path.join(fixture.root, 'ORIGINAL-RESULT.json'),
    JSON.stringify({ parent, results, lines, locator, rows, failures }, null, 2),
  );
  if (carrier !== undefined) {
    expect(parent.status, JSON.stringify({ parent, results, lines })).toBe('completed');
    expect(carrierInput).toBeDefined();
    expect(carrierResult).toBeDefined();
    await host.close();
    host = undefined;
    fixture.ports = {} as NativeDialoguePorts;
    closeDb();
    const db = new Database(path.join(project, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
      fileMustExist: true,
    });
    let original: unknown;
    let attempts: { outcome_json: string }[] = [];
    try {
      const mapping = db
        .prepare(
          "SELECT conversation_id FROM closure_pi_session_map WHERE business_id=? AND map_kind='child'",
        )
        .get(carrierInput!.childSessionId) as { conversation_id: string };
      expect(mapping).toBeDefined();
      const submissionRow = db
        .prepare('SELECT record FROM submissions WHERE conversation_id=? AND request_id=?')
        .get(Number(mapping.conversation_id), carrierInput!.requestId) as {
        record: string;
      };
      const submission = JSON.parse(submissionRow.record);
      const answer =
        submission.answer === undefined
          ? undefined
          : JSON.parse(
              (
                db
                  .prepare('SELECT record FROM entries WHERE conversation_id=? AND id=?')
                  .get(Number(mapping.conversation_id), submission.answer) as { record: string }
              ).record,
            );
      attempts = db
        .prepare('SELECT outcome_json FROM closure_pi_attempts WHERE conversation_id=?')
        .all(mapping.conversation_id) as typeof attempts;
      expect(attempts.length).toBeGreaterThan(0);
      expect(
        attempts.every((row) => JSON.parse(row.outcome_json).arcPhysicalInput === undefined),
      ).toBe(true);
      if (carrierResult!.status === 'completed') {
        const task = JSON.parse(
          (
            db.prepare('SELECT record FROM tasks WHERE id=?').get(answer.byTaskId) as {
              record: string;
            }
          ).record,
        );
        qualifyNativeOriginalAnswer({
          conversationId: mapping.conversation_id,
          originalRequestId: carrierInput!.requestId,
          submission,
          answer,
          task,
        });
        expect(answer.model[0].api).toBe(carrier === 'missing' ? undefined : carrier);
        original = { mapping, submission, answer, task };
      } else original = { mapping, submission, answer };
    } finally {
      db.close();
    }
    const history = arcSummaryHistoryProjection(listLatestArcSummaries(registry.projectId));
    const unsupported = carrier === 'anthropic-messages' || carrier === 'closure-gateway';
    if (unsupported) {
      expect(carrierResult!.status, JSON.stringify(carrierResult)).toBe('completed');
      if (carrierResult!.status === 'completed')
        expect(carrierResult!.arcAuditLocator).toBeUndefined();
      expect(history).toMatchObject({ qualified: false, count: 0, summaries: [], historyCount: 1 });
      expect(history.auditHistory[0]).toMatchObject({ qualification: { status: 'unverified' } });
      const write = results.find(
        (value) =>
          typeof value === 'object' &&
          value !== null &&
          'tool' in value &&
          value.tool === 'record_arc_audit',
      ) as { result: { metadata: unknown } };
      expect(write.result.metadata).toMatchObject({ recorded: true, qualified: false });
    } else {
      expect(history).toMatchObject({ qualified: false, count: 0, summaries: [], historyCount: 0 });
      if (carrierResult!.status === 'completed') {
        expect(carrierResult!.arcAuditLocator).toBeDefined();
        let refusal: unknown;
        try {
          readNativeCompletedArcAudit(carrierResult!.arcAuditLocator!);
        } catch (error) {
          refusal = error;
        }
        expect(refusal).toMatchObject({
          issues: [{ code: 'invalid_type', expected: 'object', path: [] }],
        });
      } else expect(carrierResult!.status).toBe('error');
    }
    expect(rows).toHaveLength(0);
    expect(readFileSync(path.join(project, 'project.yaml'))).toEqual(originalYaml);
    writeFileSync(
      path.join(fixture.root, 'CARRIER-RESULT.json'),
      JSON.stringify(
        {
          carrier,
          parent,
          carrierResult,
          original,
          attempts,
          history,
          providerCalls: sequence,
          physicalHTTP: 0,
          syntheticCost: true,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (unitClosure) {
    expect(parent.status, JSON.stringify({ parent, results, lines })).toBe('completed');
    expect(locator, JSON.stringify({ results, lines })).toBeDefined();
    expect(readNativeCompletedArcAudit(locator!).result).toEqual(activeAudit);
    await host.close();
    host = undefined;
    fixture.ports = {} as NativeDialoguePorts;
    closeDb();
    const cold = arcSummaryHistoryProjection(listLatestArcSummaries(registry.projectId));
    expect(cold, JSON.stringify({ cold, results, lines })).toMatchObject({
      qualified: true,
      count: 1,
      historyCount: 1,
    });
    const stored = readArcSummary(registry.projectId, activeArcRef, 'closure');
    expect(stored).toMatchObject({
      arcRef: activeArcRef,
      arcKind: 'unit',
      auditKind: 'closure',
      fromEpisodeIndex: 0,
      toEpisodeIndex: 1,
      qualification: { status: 'current', reason: 'native-completed-input-qualified' },
    });
    expect(stored?.result).toEqual(activeAudit);
    expect(readFileSync(path.join(project, 'project.yaml'))).toEqual(originalYaml);
    expect(failures).toEqual([]);
    expect(finished).toBe(sequence);
    expect(
      rows.every((row) => row.requestComplete && row.responseFinished && row.earlyClose !== true),
    ).toBe(true);
    return;
  }
  if (finalAuthorAwait) {
    // The final source change also reaches the original parent's next admission
    // fence. Preserve that real refusal rather than asserting a clean generation.
    expect(parent).toEqual({
      status: 'error',
      error: 'unanswered: model_error: native-chapter-source-prior-chapter-drift',
    });
    await host.close();
    host = undefined;
    fixture.ports = {} as NativeDialoguePorts;
    return;
  }
  expect(parent.status, JSON.stringify({ parent, results, lines })).toBe('completed');
  expect(locator, JSON.stringify({ results, lines })).toBeDefined();
  const completed = readNativeCompletedArcAudit(locator!);
  expect(completed.result).toEqual(audit);
  if (!first || !second || !incomplete)
    throw new Error('original producer did not finish full and partial children');
  const reopen = async () =>
    openClosureDialogueHost({
      projectPath: project!,
      gateway,
      workbenchSources: sourceLifecycleReadPort,
      resolveWorkbenchIdentity: () => identity.identity,
      resolveWorkIdentity: () => identity.identity,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 8000000 }) },
    });
  const foreignDir = path.join(fixture.root, 'foreign-work');
  mkdirSync(foreignDir);
  allowPath(foreignDir);
  const foreignDoc = createEmptyProjectDocument('TEST genuine different work', 'novel');
  saveProject(foreignDir, foreignDoc);
  const foreignRegistry = ensureProject({
    name: foreignDoc.meta.name,
    type: 'novel',
    path: foreignDir,
    localFingerprint: foreignDir,
  });
  const foreignGateway = createGatewayModels();
  foreignGateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'TEST/private HTTP provider contract',
    contextWindow: 100000,
    maxOutputTokens: 4096,
  });
  const foreignHost = await openClosureDialogueHost({
    projectPath: foreignDir,
    gateway: foreignGateway,
    resolveWorkIdentity: () => ({
      namespace: 'project',
      workId: foreignDoc.meta.id,
      registryId: foreignRegistry.projectId,
    }),
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 8000000 }) },
  });
  let foreignOperation: import('@closure/shared-contracts').PiNativeOperationRef;
  try {
    const capture = captureNativeOperation(
      {
        projectPath: foreignDir,
        roles: {
          'plan-review': {
            slot: 'plan-review',
            maxOutputTokens: 512,
            toolCandidates: [],
            permissionMode: 'readonly',
            maxRounds: 1,
          },
        },
        runPlan: { planId: 'TEST-foreign-original' },
      },
      () => ({ ceilingTokens: 8000000 }),
    );
    const actual = await foreignHost.ports.runNativeOperationRoot!({
      projectPath: foreignDir,
      source: 'chapter-chain',
      invocationKey: 'TEST-foreign-original',
      attempt: 1,
      rootCallKey: 'TEST-foreign-original#1',
      capture,
      role: 'plan-review',
      systemPrompt: 'TEST native plan',
      userContent: 'TEST real different-work original',
    });
    foreignOperation = actual.operation;
    expect(actual.content).toBe('TEST plan');
    expect(actual.nativeEntryId).toMatch(/^\d+$/);
    withNativeReadonlySnapshot(foreignDir, (tx) => {
      const map = tx.getSync<{ conversation_id: string }>(
        'SELECT conversation_id FROM closure_pi_session_map WHERE business_id=?',
        actual.operation.sessionId,
      )!;
      const submission = JSON.parse(
        tx.getSync<{ record: string }>(
          'SELECT record FROM submissions WHERE conversation_id=? AND request_id=?',
          Number(map.conversation_id),
          actual.operation.originalRequestId,
        )!.record,
      );
      const answer = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM entries WHERE id=?', submission.answer)!
          .record,
      );
      const task = JSON.parse(
        tx.getSync<{ record: string }>('SELECT record FROM tasks WHERE id=?', answer.byTaskId)!
          .record,
      );
      qualifyNativeOriginalAnswer({
        conversationId: map.conversation_id,
        originalRequestId: actual.operation.originalRequestId,
        submission,
        answer,
        task,
      });
      const attempts = tx.allSync<{ phase: string; task_id: string; cutoff: string | null }>(
        "SELECT phase,task_id,cutoff FROM closure_pi_attempts WHERE conversation_id=? AND status!='denied'",
        map.conversation_id,
      );
      qualifyNativeOriginalConsumedSystem(tx, {
        conversationId: map.conversation_id,
        submission,
        answer,
        attempts,
        systemSha256: sha('TEST native plan'),
        toolContext: false,
      });
    });
  } finally {
    await foreignHost.close();
  }
  const childSessionId = withNativeReadonlySnapshot(
    project,
    (tx) =>
      tx.getSync<{ business_id: string }>(
        'SELECT business_id FROM closure_pi_session_map WHERE conversation_id=?',
        first!.conversationId,
      )!.business_id,
  );
  finalFixture = {
    first,
    second,
    partial: incomplete,
    registryId: registry.projectId,
    foreignOperation,
    roleRefusals,
    originalYaml,
    reopen,
    replacements,
    wrongTargetRefused,
    parentSessionId: actualSession.id,
    childSessionId,
    candidates: [...candidates['review-judge']],
    setPartial: (value) => {
      partial = value;
    },
  };
  await host.close();
  host = undefined;
  fixture.ports = {} as NativeDialoguePorts;
  closeDb();
  const cold = arcSummaryHistoryProjection(listLatestArcSummaries(registry.projectId));
  expect(cold, JSON.stringify({ cold, results, lines })).toMatchObject({
    qualified: true,
    count: 1,
    historyCount: 1,
  });
  expect(readFileSync(path.join(project, 'project.yaml'))).toEqual(originalYaml);
  expect(failures).toEqual([]);
  expect(finished).toBe(sequence);
  expect(
    rows.every((row) => row.requestComplete && row.responseFinished && row.earlyClose !== true),
  ).toBe(true);
  writeFileSync(
    path.join(fixture.root, 'NATIVE-COMPLETION.json'),
    JSON.stringify(
      { parent, results, lines, locator, completed, cold, rows, failures, syntheticCost: true },
      null,
      2,
    ),
  );
}
it('original post-settle workflow publishes only complete physical child input and cold native-qualified answers', () =>
  retainBody(runOriginalArcScenario(true)));

it('foreign operation, request, persisted answer and work locators cannot qualify', () => {
  const f = owned();
  expect(() =>
    readNativeCompletedArcAudit({
      ...f.second,
      operation: {
        ...f.second.operation,
        originalRequestId: f.second.operation.originalRequestId + '-foreign',
      },
    }),
  ).toThrow('operation-role');
  expect(() =>
    readNativeCompletedArcAudit({ ...f.second, requestId: f.partial.requestId }),
  ).toThrow('binding-unavailable');
  expect(() =>
    readNativeCompletedArcAudit({ ...f.second, answerEntryId: f.partial.answerEntryId }),
  ).toThrow('answer-unavailable');
  expect(() => readNativeCompletedArcAudit({ ...f.second, operation: f.foreignOperation })).toThrow(
    'child-map',
  );
});
it('sampled closed native storage replacement cannot promote the old envelope even with identical retained records', () => {
  const f = owned();
  const file = path.join(project!, '.closure/runtime/pi-durable.sqlite');
  const before = readFileSync(file);
  renameSync(file, file + '.original-retained');
  copyFileSync(file + '.original-retained', file);
  expect(sha(readFileSync(file))).toBe(sha(before));
  // Reuses Axis's declared sampled generation identity; no private SQLite-FD atomicity claim.
  expect(arcSummaryHistoryProjection(listLatestArcSummaries(f.registryId))).toMatchObject({
    qualified: false,
    count: 0,
    historyCount: 1,
  });
});
it('actual original answer A to B to A replacement never revives the old locator', () =>
  retainBody(
    (async () => {
      const f = owned();
      expect(readNativeCompletedArcAudit(f.first).result).toEqual(audit);
      host = await f.reopen();
      fixture.ports = host.ports;
      const originalSource = await createNativeChapterSourceValidator({
        projectPath: project!,
        operation: f.first.operation,
        readOriginalSourceRevisions: host.ports.readNativeOperationSourceRevisions!,
        readReceipts: host.ports.readNativeOperationSourceReceipts!,
      });
      const abort = ownedAbort();
      for (const tag of ['B', 'A']) {
        const replacement = await host.ports.runNativeChild(
          {
            projectPath: project!,
            childSessionId: f.childSessionId,
            parentSessionId: f.parentSessionId,
            requestId: `TEST-replacement-${tag}`,
            role: 'arc-audit-agent',
            systemPrompt: `TEST answer replacement ${tag}`,
            taskPrompt: `TEST original Arc answer replacement ${tag}`,
            arcAudit: {
              auditKind: 'closure',
              arcRef: 'test-arc',
              arcKind: 'volume',
              span: audit.span,
            },
            operation: {
              ref: f.first.operation,
              role: 'review-judge',
              source: 'chapter-chain',
              invocationKey: `TEST-replacement-${tag}`,
              attempt: 1,
              validateSource: originalSource.validateSource,
            },
            tools: [],
            resolveTools: () => [],
            toolCandidates: f.candidates,
            permissionMode: 'readonly',
            maxRounds: 30,
            abort: abort.signal,
          },
          async () => {
            throw new Error('replacement has no new tool calls');
          },
        );
        f.replacements.push(replacement);
        writeFileSync(
          path.join(fixture.root, 'ACTUAL-REPLACEMENTS.json'),
          JSON.stringify(f.replacements, null, 2),
        );
        expect(replacement.status, JSON.stringify(replacement)).toBe('completed');
        expect(() => readNativeCompletedArcAudit(f.first)).toThrow('authority-stale-input');
      }
      expect(arcSummaryHistoryProjection(listLatestArcSummaries(f.registryId))).toMatchObject({
        qualified: false,
        count: 0,
        historyCount: 1,
      });
      // Independent full native control retains current source facts for the later
      // source-replacement cases. The original workflow positive above is not replayed.
      f.setPartial(false);
      const spec = f.candidates.find(
        (tool) => tool.id === 'read_chapters' || tool.id === 'chapter_read',
      );
      if (!spec) throw new Error('original read manifest missing');
      const current = await host.ports.runNativeChild(
        {
          projectPath: project!,
          childSessionId: 'TEST-independent-source-control',
          parentSessionId: f.parentSessionId,
          requestId: 'TEST-independent-source-control',
          role: 'arc-audit-agent',
          systemPrompt: 'TEST full source control',
          taskPrompt: 'TEST whole original Arc span',
          arcAudit: {
            auditKind: 'closure',
            arcRef: 'test-arc',
            arcKind: 'volume',
            span: audit.span,
          },
          operation: {
            ref: f.first.operation,
            role: 'review-judge',
            source: 'chapter-chain',
            invocationKey: 'TEST-independent-source-control',
            attempt: 1,
            validateSource: originalSource.validateSource,
          },
          tools: [spec],
          resolveTools: () => [spec],
          toolCandidates: f.candidates,
          permissionMode: 'readonly',
          maxRounds: 30,
          abort: abort.signal,
        },
        (call) =>
          chapterReadHandler({
            params: call.args as Record<string, unknown>,
            projectDir: project!,
            sessionId: 'TEST-independent-source-control',
            abort: abort.signal,
          }),
      );
      expect(current.status, JSON.stringify(current)).toBe('completed');
      if (current.status !== 'completed' || !current.arcAuditLocator)
        throw new Error('independent source control unavailable');
      f.second = current.arcAuditLocator;
      expect(readNativeCompletedArcAudit(f.second).result).toEqual(audit);
      writeFileSync(
        path.join(fixture.root, 'INDEPENDENT-SOURCE-CONTROL.json'),
        JSON.stringify({ replacements: f.replacements, current }, null, 2),
      );
      await host.close();
      host = undefined;
      fixture.ports = {} as NativeDialoguePorts;
    })(),
  ));
it('same-version original project replacement and restored bytes remain unavailable', () => {
  const f = owned();
  const rootFile = path.join(project!, 'project.yaml');
  const outlineShardFile = path.join(project!, 'canon/outline.yaml');
  const shardContainsPlan = readFileSync(rootFile, 'utf8').includes('TEST authored plan retained')
    ? false
    : true;
  const file = shardContainsPlan ? outlineShardFile : rootFile;
  const beforeBytes = shardContainsPlan ? readFileSync(outlineShardFile) : f.originalYaml;
  const changed = beforeBytes
    .toString()
    .replace('TEST authored plan retained', 'TEST authored plan replaced');
  expect(changed).not.toBe(beforeBytes.toString());
  writeFileSync(file, changed);
  expect(() => readNativeCompletedArcAudit(f.second)).toThrow('recipe-source-changed');
  writeFileSync(file, beforeBytes);
  expect(() => readNativeCompletedArcAudit(f.second)).toThrow('recipe-source-changed');
});
it('equal-size original chapter replacement, byte restore and deletion refuse current reading', () => {
  const f = owned();
  const file = path.join(project!, 'chapters/one.md');
  const before = readFileSync(file);
  const changed = Buffer.from(before.toString().replace('ONE', 'NEW'));
  expect(changed.length).toBe(before.length);
  expect(sha(changed)).not.toBe(sha(before));
  writeFileSync(file, changed);
  expect(() => readNativeCompletedArcAudit(f.second)).toThrow('chapter-source-changed');
  writeFileSync(file, before);
  expect(() => readNativeCompletedArcAudit(f.second)).toThrow('chapter-source-changed');
  renameSync(file, file + '.deleted-retained');
  expect(() => readNativeCompletedArcAudit(f.second)).toThrow('chapter-source-changed');
  expect(arcSummaryHistoryProjection(listLatestArcSummaries(f.registryId))).toMatchObject({
    qualified: false,
    count: 0,
    historyCount: 1,
  });
});
it('cancellation refuses the original late publication callback before any writer runs', () =>
  retainBody(
    (async () => {
      const f = owned();
      host = await f.reopen();
      fixture.ports = host.ports;
      await host.ports.cancelNativeOperation!({
        operation: f.second.operation,
        reason: 'TEST explicit author cancellation',
      });
      expect(() => readNativeCompletedArcAudit(f.second)).toThrow(
        /authority-conversation-cancelled/,
      );
      let entered = false;
      await expect(
        host.ports.runNativeOperationTool!(
          {
            operation: f.second.operation,
            role: 'chain-mutation',
            toolId: 'record_arc_audit',
            invocationKey: 'TEST-late-publication',
            params: { auditKind: 'closure', result: audit, nativeCompletedInput: f.second },
          },
          async () => {
            entered = true;
            throw new Error('late callback must not enter writer');
          },
        ),
      ).rejects.toThrow();
      expect(entered).toBe(false);
      await host.close();
      host = undefined;
    })(),
  ));
it('legacy original writer rows stay unverified history and authored plans remain intact', () =>
  retainBody(
    (async () => {
      const f = owned();
      const recorded = await recordArcAuditHandler({
        params: { auditKind: 'closure', result: audit },
        projectDir: project!,
        sessionId: 'TEST-legacy-history',
        abort: ownedAbort().signal,
      });
      expect(recorded.metadata).toMatchObject({ recorded: true, qualified: false });
      closeDb();
      expect(arcSummaryHistoryProjection(listLatestArcSummaries(f.registryId))).toMatchObject({
        qualified: false,
        count: 0,
        historyCount: 1,
      });
      expect(readFileSync(path.join(project!, 'project.yaml'))).toEqual(f.originalYaml);
    })(),
  ));

it('the actual native producer refuses foreign configured roles and caller-owned recipes before transport', () => {
  expect(owned().roleRefusals).toEqual([
    { status: 'error', error: 'native-arc-configured-role-required' },
    { status: 'error', error: 'native-arc-recipe-reserved' },
  ]);
});

it('publication cannot substitute an Arc target under a grant for caller-supplied operands', () => {
  expect(owned().wrongTargetRefused).toBe(true);
});

it('Arc D4 original native transport refuses replaced omitted reordered prompts and foreign prepared input before wire', () => {
  expect(wireRefusals).toEqual([...corruptionKinds]);
});
it('Arc D4 settled ledger rejects damaged publication result producer and original record', () =>
  retainBody(
    (async () => {
      const f = owned(),
        copy = path.join(fixture.root, 'publication-ledger-negative-copy.sqlite');
      copyFileSync(path.join(project!, '.closure/runtime/pi-durable.sqlite'), copy);
      const adapter = BetterSqliteAdapter.open(copy);
      try {
        const original = adapter.transactionSync((tx) => {
          assertNativeOperationToolsSettledInTx(tx, [f.first.operation]);
          return tx.getSync<{
            occurrence_key: string;
            session_id: string;
            authority_json: string;
            evidence_json: string;
            result_json: string;
          }>(
            "SELECT occurrence_key,session_id,authority_json,evidence_json,result_json FROM closure_pi_occurrences WHERE tool_id='record_arc_audit' AND status='confirmed'",
          )!;
        });
        expect(original).toBeDefined();
        const outcomes: { kind: string; error: string }[] = [];
        for (const kind of [
          'missing-publication',
          'bad-witness',
          'wrong-result',
          'wrong-disposition',
          'foreign-producer',
          'wrong-original-record',
        ]) {
          const evidence = JSON.parse(original.evidence_json),
            result = JSON.parse(original.result_json),
            authority = JSON.parse(original.authority_json);
          let session = original.session_id;
          if (kind === 'missing-publication') delete evidence.publication;
          else if (kind === 'bad-witness') evidence.publication.witnessSha256 = 'not-a-hash';
          else if (kind === 'wrong-result') result.metadata.nativeArcPublication.arcRef = 'foreign';
          else if (kind === 'wrong-disposition')
            result.metadata.nativeLeafDisposition.evidence.publication.arcRef = 'foreign';
          else if (kind === 'wrong-original-record') session += 'foreign';
          else {
            const producer = JSON.parse(authority.revisions[NATIVE_TOOL_PRODUCER_REVISION]);
            producer.params.result.arcRef = 'foreign';
            producer.paramsHash = nativeSourceHash(producer.params);
            authority.revisions[NATIVE_TOOL_PRODUCER_REVISION] = JSON.stringify(producer);
          }
          const rollback = new Error('TEST rollback negative mutation');
          let rejection: unknown;
          expect(() =>
            adapter.transactionSync((tx) => {
              tx.runSync(
                'UPDATE closure_pi_occurrences SET evidence_json=?,result_json=?,authority_json=?,session_id=? WHERE occurrence_key=?',
                JSON.stringify(evidence),
                JSON.stringify(result),
                JSON.stringify(authority),
                session,
                original.occurrence_key,
              );
              try {
                assertNativeOperationToolsSettledInTx(tx, [f.first.operation]);
              } catch (error) {
                rejection = error;
              }
              throw rollback;
            }),
          ).toThrow(rollback);
          expect(rejection, kind).toBeInstanceOf(Error);
          outcomes.push({ kind, error: String(rejection) });
        }
        adapter.transactionSync((tx) =>
          assertNativeOperationToolsSettledInTx(tx, [f.first.operation]),
        );
        writeFileSync(
          path.join(fixture.root, 'PUBLICATION-NEGATIVES.json'),
          JSON.stringify({ actualOriginal: original, outcomes }, null, 2),
        );
      } finally {
        await adapter.close();
      }
    })(),
  ));
it('Arc D4 final author-reference await downgrades the original current witness after a chapter changes', () =>
  retainBody(
    (async () => {
      await closeFixture();
      rows.length = 0;
      peerFailures.length = 0;
      finalFixture = undefined;
      fixture.root = process
        .getBuiltinModule('node:fs')
        .mkdtempSync(path.join(path.dirname(fixture.root), 'native-arc-final-gate-'));
      await runOriginalArcScenario(false, true);
    })(),
  ));

it.each([
  'closure-gateway',
  'anthropic-messages',
  'openai-completions',
  'TEST-unknown-api',
  'missing',
])(
  'Arc D4 original persisted carrier %s retains only explicit unsupported history without qualification',
  (carrier) =>
    retainBody(
      (async () => {
        await closeFixture();
        rows.length = 0;
        peerFailures.length = 0;
        finalFixture = undefined;
        fixture.root = process
          .getBuiltinModule('node:fs')
          .mkdtempSync(path.join(path.dirname(fixture.root), 'native-arc-carrier-'));
        await runOriginalArcScenario(false, false, carrier);
      })(),
    ),
);

it('unit closure recipe gate accepts closure+unit span chapters and refuses stagnation+unit or closure+line/growth', () =>
  retainBody(
    (async () => {
      await closeFixture();
      rows.length = 0;
      peerFailures.length = 0;
      finalFixture = undefined;
      fixture.root = process
        .getBuiltinModule('node:fs')
        .mkdtempSync(path.join(path.dirname(fixture.root), 'native-arc-unit-recipe-'));
      const unitProject = path.join(fixture.root, 'unit-recipe-work');
      mkdirSync(path.join(unitProject, 'chapters'), { recursive: true });
      allowPath(unitProject);
      try {
        const doc = createEmptyProjectDocument('TEST unit recipe gate', 'novel');
        Object.assign(doc, {
          episode_outlines: [
            { id: 'ep-0', index: 0, title: 'Zero', chapterId: 'c0' },
            { id: 'ep-1', index: 1, title: 'One', chapterId: 'c1' },
            { id: 'ep-2', index: 2, title: 'Two', chapterId: 'c2' },
          ],
          novel: {
            chapters: ['c0', 'c1', 'c2'].map((id, index) => ({
              id,
              title: id,
              sort_order: index,
              sections: [{ id: `${id}-section`, sort_order: 0, content_file: `chapters/${id}.md` }],
            })),
          },
          arc_registry: {
            beats: [
              {
                id: 'u-adv',
                episodeId: 'ep-1',
                episodeIndex: 1,
                arcRef: 'unit-1',
                arcKind: 'unit' as const,
                action: 'advance' as const,
              },
              {
                id: 'u-cls',
                episodeId: 'ep-2',
                episodeIndex: 2,
                arcRef: 'unit-1',
                arcKind: 'unit' as const,
                action: 'close' as const,
                grounding: '单元收官原句',
              },
              {
                id: 'l-adv',
                episodeId: 'ep-0',
                episodeIndex: 0,
                arcRef: 'line-a',
                arcKind: 'line' as const,
                action: 'advance' as const,
              },
              {
                id: 'g-adv',
                episodeId: 'ep-0',
                episodeIndex: 0,
                arcRef: 'growth:hero',
                arcKind: 'growth' as const,
                action: 'advance' as const,
              },
            ],
            version: 1,
          },
        });
        saveProject(unitProject, doc);
        ensureProject({
          name: doc.meta.name,
          type: 'novel',
          path: unitProject,
          localFingerprint: unitProject,
        });
        const op = { projectPath: unitProject, sessionId: 's-unit', originalRequestId: 'req-unit' };
        const recipe = captureNativeArcRecipe({
          projectPath: unitProject,
          operation: op,
          role: 'review-judge',
          request: {
            auditKind: 'closure',
            arcRef: 'unit-1',
            arcKind: 'unit',
            span: { fromEpisodeIndex: 1, toEpisodeIndex: 2 },
          },
          systemPrompt: 'sys',
          taskPrompt: 'task',
        });
        expect(recipe.request).toEqual({
          auditKind: 'closure',
          arcRef: 'unit-1',
          arcKind: 'unit',
          span: { fromEpisodeIndex: 1, toEpisodeIndex: 2 },
        });
        expect(recipe.chapters.map((c) => c.chapterId)).toEqual(['c1', 'c2']);

        expect(() =>
          captureNativeArcRecipe({
            projectPath: unitProject,
            operation: op,
            role: 'review-judge',
            request: {
              auditKind: 'stagnation',
              arcRef: 'unit-1',
              arcKind: 'unit',
              span: { fromEpisodeIndex: 1, toEpisodeIndex: 2 },
            },
            systemPrompt: 'sys',
            taskPrompt: 'task',
          }),
        ).toThrow('native-arc-recipe-purpose');
        expect(() =>
          captureNativeArcRecipe({
            projectPath: unitProject,
            operation: op,
            role: 'review-judge',
            request: {
              auditKind: 'closure',
              arcRef: 'line-a',
              arcKind: 'line',
              span: { fromEpisodeIndex: 0, toEpisodeIndex: 0 },
            },
            systemPrompt: 'sys',
            taskPrompt: 'task',
          }),
        ).toThrow('native-arc-recipe-purpose');
        expect(() =>
          captureNativeArcRecipe({
            projectPath: unitProject,
            operation: op,
            role: 'review-judge',
            request: {
              auditKind: 'closure',
              arcRef: 'growth:hero',
              arcKind: 'growth',
              span: { fromEpisodeIndex: 0, toEpisodeIndex: 0 },
            },
            systemPrompt: 'sys',
            taskPrompt: 'task',
          }),
        ).toThrow('native-arc-recipe-purpose');

        const lineRecipe = captureNativeArcRecipe({
          projectPath: unitProject,
          operation: op,
          role: 'review-judge',
          request: {
            auditKind: 'stagnation',
            arcRef: 'line-a',
            arcKind: 'line',
            span: { fromEpisodeIndex: 0, toEpisodeIndex: 0 },
          },
          systemPrompt: 'sys',
          taskPrompt: 'task',
        });
        expect(lineRecipe.request.arcKind).toBe('line');

        const unitResult: ArcAuditResult = {
          arcRef: 'unit-1',
          arcKind: 'unit',
          span: { fromEpisodeIndex: 1, toEpisodeIndex: 2 },
          findings: [],
          degraded: false,
        };
        expect(() =>
          assertNativeArcPublicationTarget(
            { auditKind: 'closure', result: unitResult },
            { auditKind: 'closure', result: unitResult },
          ),
        ).not.toThrow();
        expect(() =>
          assertNativeArcPublicationTarget(
            { auditKind: 'closure', result: unitResult },
            { auditKind: 'closure', result: { ...unitResult, arcKind: 'volume' } },
          ),
        ).toThrow('native-arc-publication-target-mismatch');
      } finally {
        closeDb();
        revokePath(unitProject);
      }
    })(),
  ));

it('unit closure native post-settle workflow publishes qualified closure/unit audit and cold repository roundtrip', () =>
  retainBody(
    (async () => {
      await closeFixture();
      rows.length = 0;
      peerFailures.length = 0;
      finalFixture = undefined;
      fixture.root = process
        .getBuiltinModule('node:fs')
        .mkdtempSync(path.join(path.dirname(fixture.root), 'native-arc-unit-e2e-'));
      await runOriginalArcScenario(false, false, undefined, true);
    })(),
  ));
