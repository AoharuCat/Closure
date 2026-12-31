// Actual native/SQLite/identity/default gateway; all HTTP and usage are owned TEST fixtures.
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai';
import { DEFAULT_TRANSIENT_MAX_RETRIES } from '@closure/model-protocols';
import type { Json, ModelConfig, PiNativeOwnerScope } from '@closure/shared-contracts';
import { _setGatewayRetryPolicyForTest } from '@closure/shell-core/model/modelRetryContext';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';
const fixture = await vi.hoisted(async () => {
  const fs = await import('node:fs'),
    os = await import('node:os'),
    paths = await import('node:path');
  return {
    home: fs.mkdtempSync(paths.join(os.tmpdir(), 'TEST-owner-suite-')),
    config: undefined as ModelConfig | undefined,
  };
});
// The documented local test seam changes only this isolated test module's home.
// Registration/identity/registry initialization are the actual production code.
vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  homedir: () => fixture.home,
}));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => fixture.config,
}));
vi.mock('../../main/ipc/clientIdentity', () => ({
  computeClientUserAgent: () => 'TEST-owned-project-owner/1',
}));
vi.mock('@closure/shell-core/logger', () => ({
  getLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb, getDb } from '@closure/storage-engine/db';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { resolveProjectWorkIdentity } from '../../main/fs/sourceObserver';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { PiGatewayServices } from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import { externalTargetMatchesSelection } from '@closure/pi-runtime-host/runtime/piDurable/externalInvocationFacts';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { resolveModel } from '../../main/ipc/modelGatewayIpc';
import {
  captureExternalAuthoritySnapshot,
  externalAuthorityMatches,
  externalAuthorityRowMatches,
  externalAuthoritySnapshotSchema,
} from '@closure/pi-runtime-host/runtime/piDurable/externalAuthoritySnapshot';
import { BetterSqliteAdapter } from '@closure/pi-runtime-host/runtime/piDurable/sqliteAdapter';
import { applyClosurePiHostSchema } from '@closure/pi-runtime-host/runtime/piDurable/hostSchema';
import { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import { nativeSubmissionBinding } from '@closure/pi-runtime-host/runtime/piDurable/boundary';
import { canonicalJsonHash } from '@closure/shell-core/core/storeRuntimeCore';
import { nativeSourceHash } from '../../main/runtime/piDurable/nativeOperationTool';
import {
  exactLoopbackFetch,
  listenLoopback,
  parseRefusalSeed,
  readRefusalState,
  refusalTables,
  stableRows,
  terminalTurn,
  validateRefusalSeed,
  type RefusalSeed,
} from './ownerScopeBindingFixture';

const hosts: ClosureDialogueHost[] = [],
  adapters: BetterSqliteAdapter[] = [],
  servers: Server[] = [];
function evidence(name: string, data: unknown) {
  const root = process.env.OWNER_SCOPE_EVIDENCE ?? path.join(fixture.home, 'evidence');
  mkdirSync(root, { recursive: true });
  writeFileSync(path.join(root, name + '.json'), JSON.stringify(data, null, 2));
}
function errorFact(error: unknown) {
  return error instanceof Error
    ? { name: error.name, message: error.message, stack: error.stack }
    : error;
}
async function closeResources() {
  const failures: unknown[] = [];
  const steps = [
    ...hosts.splice(0).map((host) => () => host.close()),
    ...adapters.splice(0).map((adapter) => () => adapter.close()),
    ...servers
      .splice(0)
      .map(
        (server) => () =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
    () => closeDb(),
  ];
  try {
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
  } finally {
    try {
      fixture.config = undefined;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) {
    evidence('normal-close-failure-' + randomUUID(), {
      failures: failures.map(errorFact),
      allCloseStepsAttempted: steps.length,
    });
    throw new AggregateError(failures, 'TEST owner normal resource close failures');
  }
}
afterEach(closeResources);
afterAll(closeResources);
function registeredProject() {
  const projectPath = mkdtempSync(path.join(tmpdir(), 'TEST-owner-project-'));
  const document = createEmptyProjectDocument('TEST owner-qualified work');
  saveProject(projectPath, document);
  const registration = ensureProject({
    name: document.meta.name,
    type: 'novel',
    localFingerprint: projectPath,
    path: projectPath,
  });
  expect(homedir()).toBe(fixture.home);
  expect(getDb().name).toBe(
    path.join(resolveClosureDataDir({ homedir: fixture.home }), 'data', 'projects.db'),
  );
  const work = actualIdentity(projectPath);
  expect(work).toEqual({
    namespace: 'project',
    workId: document.meta.id,
    registryId: registration.projectId,
  });
  evidence('registry-isolation', {
    registryHome: fixture.home,
    database: getDb().name,
    productionIdentity: work,
    noAmbientRegistryOpened: true,
  });
  return { projectPath, work };
}
function actualIdentity(projectPath: string) {
  const value = resolveProjectWorkIdentity(projectPath);
  if (!value.ok) throw new Error(`TEST actual project identity refused:${value.errorKind}`);
  return value.identity;
}
let historical: RefusalSeed;
beforeAll(async () => {
  const { projectPath, work } = registeredProject();
  const ownerScope = {
    kind: 'project' as const,
    projectPath,
    workId: work.workId,
    registryId: work.registryId,
  };
  mkdirSync(path.join(projectPath, '.closure/runtime'), { recursive: true });
  const runtime = await openClosurePiDurableRuntime({
    dbPath: path.join(projectPath, '.closure/runtime/pi-durable.sqlite'),
    openMode: 'create',
    ownerId: randomUUID(),
    actor: 'desktop-main',
    projectPath,
    ownerScope,
    models: createModels(),
  });
  let conversationId: string;
  const original = {
    sessionId: 'TEST-controlled-rejected-session',
    requestId: 'TEST-controlled-rejected-original',
    userContent: 'TEST controlled historical prompt, not an executed C9 input',
  };
  try {
    const conversation = await runtime.harness.createConversation(
      { ownership: { kind: 'ownerless' } },
      BACKGROUND_CONTEXT,
    );
    conversationId = String(conversation.id);
    runtime.adapter.transactionSync((tx) =>
      tx.runSync(
        'INSERT INTO closure_pi_session_map(project_path,map_kind,business_id,conversation_id,created_at_ms,parent_business_id) VALUES(?,?,?,?,?,NULL)',
        projectPath,
        'session',
        original.sessionId,
        conversationId,
        Date.now(),
      ),
    );
    runtime.authority.setAuthority({
      scope: 'conversation',
      scopeId: conversationId,
      actor: 'desktop-main',
      projectPath,
      permissions: ['discussion'],
      ownerScope,
      revisions: {
        'closure.turn-controls': JSON.stringify({ originRequestId: original.requestId }),
      },
    });
  } finally {
    await runtime.close();
  }
  const seed = {
    version: 1,
    kind: 'controlled-historical-refusal',
    projectPath,
    identity: work,
    conversationId: conversationId!,
    original,
  };
  // Read the real created native rows. This controlled seed is not an execution
  // of C9; implementation01 retains that separate executed red and cold proof.
  const rows = readRefusalState(seed);
  historical = validateRefusalSeed({ ...seed, rows }, actualIdentity(projectPath));
  evidence('controlled-refusal-seed', historical);
});

const model = { keyId: 'TEST-owner-http', modelId: 'TEST-owner-model' };
type Mode =
  | { kind: 'ordinary' | 'after-handler' | 'drift' | 'handler-failure' }
  | { kind: 'recovery'; seed: unknown };
async function runOwnerHttp(mode: Mode = { kind: 'ordinary' }) {
  // Discriminate and parse first. No falsy or malformed recovery value can turn
  // into a fresh-project execution; there is no required external input/env.
  const parsed = mode.kind === 'recovery' ? parseRefusalSeed(mode.seed) : undefined;
  const fresh = parsed === undefined ? registeredProject() : undefined;
  const projectPath = parsed ? parsed.projectPath : fresh!.projectPath;
  const identity = () => actualIdentity(projectPath),
    work = identity();
  const recovery = parsed ? validateRefusalSeed(parsed, work) : undefined;
  const sessionId = `TEST-owner-${mode.kind}-session-${randomUUID()}`,
    requestId = `TEST-owner-${mode.kind}-original-${randomUUID()}`;
  const userContent = recovery
    ? 'TEST distinct explicit original after controlled cold reopen'
    : 'TEST current owner ordinary main';
  if (recovery) {
    expect(sessionId).not.toBe(recovery.original.sessionId);
    expect(requestId).not.toBe(recovery.original.requestId);
  }
  const rejectedBefore = recovery ? stableRows(readRefusalState(recovery)) : undefined;
  const ownerScope = {
    kind: 'project' as const,
    projectPath,
    workId: work.workId,
    registryId: work.registryId,
  };
  const requests: Array<{
      method?: string;
      url?: string;
      raw: string;
      body: { messages: unknown[]; stream: boolean };
    }> = [],
    responses: string[] = [],
    nativeEvents: unknown[] = [],
    endedStatuses: number[] = [];
  const handlerFailures: unknown[] = [],
    initialHandlerError = new Error('TEST deliberate HTTP fixture handler failure');
  const server = createServer((request, response) => {
    response.once('finish', () => endedStatuses.push(response.statusCode));
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString('utf8');
      requests.push({ method: request.method, url: request.url, raw, body: JSON.parse(raw) });
      expect(request.url).toBe('/v1/chat/completions');
      if (mode.kind === 'handler-failure') throw initialHandlerError;
      expect(requests).toHaveLength(1);
      const body = {
        id: 'TEST-owner-physical-1',
        model: model.modelId,
        choices: [
          {
            index: 0,
            delta: { content: 'TEST owner-qualified native answer' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 },
      };
      const data = `data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`;
      responses.push(data);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(data);
    })().catch((error) => {
      handlerFailures.push(error);
      try {
        const data = JSON.stringify({ error: { message: 'TEST owner HTTP handler failure' } });
        responses.push('HTTP 500: ' + data);
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        response.end(data);
      } catch (closeError) {
        handlerFailures.push(closeError);
      }
    });
  });
  await listenLoopback(server);
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST missing loopback address');
  const endpoint = `http://127.0.0.1:${address.port}`;
  vi.stubGlobal('fetch', exactLoopbackFetch(endpoint, globalThis.fetch));
  const cli = { keyId: 'TEST-unused-cli', modelId: 'TEST-cli' };
  fixture.config = {
    keys: [
      {
        id: model.keyId,
        name: 'TEST HTTP',
        protocol: 'openai-compatible',
        baseUrl: endpoint,
        apiKey: 'TEST-synthetic-key',
        models: [{ id: model.modelId, alias: 'TEST HTTP', capability: 'text', enabled: true }],
      },
      {
        id: cli.keyId,
        name: 'TEST unused CLI',
        protocol: 'claude-code-cli',
        cliExecutable: 'TEST-never-executed',
        models: [{ id: cli.modelId, alias: 'TEST CLI', capability: 'text', enabled: true }],
      },
    ],
  };
  const gateway = createGatewayModels();
  gateway.setModelHardLimits(model.keyId, model.modelId, {
    version: 1,
    provenance: 'ordinary-responder:TEST-owner',
    contextWindow: 4096,
    maxOutputTokens: 64,
  });
  const host = await openClosureDialogueHost({
    projectPath,
    resolveWorkIdentity: identity,
    resolveWorkbenchIdentity: identity,
    gateway,
    resolveExternalModel: resolveModel,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100_000 }) },
  });
  hosts.push(host);
  let mutation: unknown,
    driftSnapshot: ReturnType<typeof captureExternalAuthoritySnapshot> | undefined;
  if (mode.kind === 'drift') {
    const actualBegin = PiGatewayServices.prototype.beginModelAttemptQueued;
    vi.spyOn(PiGatewayServices.prototype, 'beginModelAttemptQueued').mockImplementation(
      async function (this: PiGatewayServices, carrier, ...args) {
        expect(mutation).toBeUndefined();
        expect(requests).toHaveLength(0);
        expect(carrier.phase).toBe('generation');
        const db = new Database(path.join(projectPath, '.closure/runtime/pi-durable.sqlite'));
        try {
          const before = db
            .prepare("SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?")
            .get(carrier.conversationId) as { owner_scope_json: string; revisions_json: string };
          expect(JSON.parse(before.owner_scope_json)).toEqual(ownerScope);
          expect(args[0]).toBeDefined();
          expect(
            externalTargetMatchesSelection(
              args[0]!,
              JSON.parse(JSON.parse(before.revisions_json)['closure.turn-controls']),
            ),
          ).toBe(true);
          const reader = BetterSqliteAdapter.open(
            path.join(projectPath, '.closure/runtime/pi-durable.sqlite'),
          );
          adapters.push(reader);
          const authority = new ClosurePiAuthority(reader, {
            defaultActor: 'desktop-main',
            defaultProjectPath: projectPath,
            defaultOwnerScope: ownerScope,
          });
          const query = {
            actor: 'desktop-main',
            expectedProjectPath: projectPath,
            expectedOwnerScope: ownerScope,
            expectedModel: carrier.model,
          };
          const issued = reader.transactionSync((tx) =>
            authority.adjudicateInTx(tx, 'conversation', carrier.conversationId, query),
          );
          if (!issued.ok)
            throw new Error('TEST original native authority must qualify before injected drift');
          driftSnapshot = captureExternalAuthoritySnapshot(issued.binding);
          expect(externalAuthorityRowMatches(driftSnapshot, before)).toBe(true);
          db.prepare(
            "UPDATE closure_pi_authority SET owner_scope_json=? WHERE scope='conversation' AND scope_id=?",
          ).run(
            JSON.stringify({ ...ownerScope, workId: 'TEST-foreign-owner' }),
            carrier.conversationId,
          );
          const refused = reader.transactionSync((tx) =>
            authority.adjudicateInTx(tx, 'conversation', carrier.conversationId, query),
          );
          expect(refused).toMatchObject({ ok: false, code: 'wrong-owner-scope' });
          mutation = {
            boundary:
              'actual beginModelAttemptQueued entry before unchanged native admission guard/default HTTP dispatch',
            carrier,
            issued,
            refused,
            driftSnapshot,
            before,
            after: db
              .prepare(
                "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?",
              )
              .get(carrier.conversationId),
          };
        } finally {
          db.close();
        }
        return actualBegin.call(this, carrier, ...args);
      },
    );
  }
  let observed:
    | ReturnType<typeof terminalTurn<Awaited<ReturnType<typeof host.ports.runNativeTurn>>>>
    | undefined;
  let terminal: Awaited<NonNullable<typeof observed>> | undefined,
    failure: unknown,
    turnJoined = false;
  try {
    if (recovery) expect(stableRows(readRefusalState(recovery))).toEqual(rejectedBefore);
    expect(requests).toHaveLength(0);
    const turn = host.ports.runNativeTurn(
      {
        projectPath,
        sessionId,
        requestId,
        userContent,
        permissionMode: 'discussion',
        modelRef: model,
        fallbacks: mode.kind === 'handler-failure' ? [] : [{ ref: cli }],
        tools: [],
        maxRounds: 6,
        abort: new AbortController().signal,
        onEvent: (event) => nativeEvents.push(event),
        runPlan: { planId: 'TEST-owner-plan' },
      },
      async () => {
        throw new Error('TEST no tools requested');
      },
    );
    observed = terminalTurn(turn);
    terminal = await observed;
    turnJoined = true;
    if (mode.kind === 'ordinary' || mode.kind === 'after-handler' || recovery) {
      expect(terminal).toMatchObject({ status: 'fulfilled', value: { status: 'completed' } });
      expect(requests).toHaveLength(1);
      expect(requests[0].body.stream).toBe(true);
      expect(JSON.stringify(requests[0].body.messages)).toContain(userContent);
      if (recovery)
        expect(JSON.stringify(requests[0].body.messages)).not.toContain(
          recovery.original.userContent,
        );
    } else {
      expect(terminal.status === 'fulfilled' ? terminal.value.status : 'rejected').not.toBe(
        'completed',
      );
    }
    const db = new Database(path.join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      const bindingRow = db
        .prepare('SELECT * FROM closure_pi_bindings WHERE request_id=?')
        .get(requestId) as { binding_json: string; payload_hash: string; created_at_ms: number };
      const binding = JSON.parse(bindingRow.binding_json);
      expect(binding.authority.ownerScope).toEqual(ownerScope);
      expect(binding.ownerScope).toEqual(ownerScope);
      expect(canonicalJsonHash(binding)).toBe(
        nativeSourceHash(
          nativeSubmissionBinding(
            binding.conversationId,
            binding.requestId,
            binding.payloadHash,
            binding.authority,
            binding.runBudget,
            binding.createdAtMs,
          ),
        ),
      );
      const authorityRow = db
        .prepare("SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id=?")
        .get(binding.conversationId) as Record<string, unknown>;
      const attempts = db
        .prepare(
          'SELECT * FROM closure_pi_attempts WHERE conversation_id=? ORDER BY admitted_at_ms,attempt_id',
        )
        .all(binding.conversationId) as Array<{
        status: string;
        denial_reason: string;
        usage_json: string | null;
        outcome_json: string | null;
      }>;
      const expectedRetryAttempts = DEFAULT_TRANSIENT_MAX_RETRIES + 1;
      expect(attempts).toHaveLength(mode.kind === 'handler-failure' ? expectedRetryAttempts : 1);
      const outcome = JSON.parse(attempts[0].outcome_json ?? 'null');
      if (mode.kind === 'drift') {
        expect(mutation).toBeDefined();
        expect(requests).toHaveLength(0);
        expect(attempts[0].status).toBe('denied');
        expect(attempts[0].denial_reason).toBe('external-target-selection-mismatch');
        expect(attempts[0].usage_json).toBeNull();
        expect(outcome?.runBudget).toBeUndefined();
        expect(driftSnapshot).toBeDefined();
        expect(externalAuthorityRowMatches(driftSnapshot, authorityRow)).toBe(false);
      } else if (mode.kind === 'handler-failure') {
        expect(handlerFailures).toEqual(Array(expectedRetryAttempts).fill(initialHandlerError));
        expect(requests).toHaveLength(expectedRetryAttempts);
        expect(endedStatuses).toEqual(Array(expectedRetryAttempts).fill(500));
        for (const attempt of attempts) {
          expect(attempt.status).toBe('unknown');
          expect(attempt.usage_json).toBeNull();
          const facts = JSON.parse(attempt.outcome_json!);
          expect(facts.runBudget.reservedTokens).toBe(4160);
          expect(facts.runBudget.settledTokens).toBeUndefined();
          expect(facts.runBudget.bound.requestAmount).toBe(4160);
        }
      } else {
        expect(attempts[0].status).toBe('settled');
        expect(outcome.externalAuthoritySnapshot.ownerScope).toEqual(ownerScope);
        expect(externalAuthorityRowMatches(outcome.externalAuthoritySnapshot, authorityRow)).toBe(
          true,
        );
        expect(outcome.runBudget.settledTokens).toBe(11);
      }
      evidence(mode.kind + '-native', {
        label:
          'Actual default gateway/native/registered identity; controlled TEST HTTP and synthetic usage',
        projectPath,
        identity: work,
        sessionId,
        requestId,
        ownerScope,
        bindingRow,
        bindingHash: canonicalJsonHash(binding),
        authorityRow,
        attempts,
        mutation,
        requests,
        responses,
        endedStatuses,
        nativeEvents,
        terminal,
      });
      await host.close();
      hosts.splice(hosts.indexOf(host), 1);
      const cold = JSON.parse(
        (
          db
            .prepare('SELECT binding_json FROM closure_pi_bindings WHERE request_id=?')
            .get(requestId) as { binding_json: string }
        ).binding_json,
      );
      expect(canonicalJsonHash(cold)).toBe(canonicalJsonHash(binding));
      expect(identity()).toEqual(work);
      if (recovery) {
        expect(binding.conversationId).not.toBe(recovery.conversationId);
        const rejectedAfter = stableRows(readRefusalState(recovery));
        expect(rejectedAfter).toEqual(rejectedBefore);
        evidence('controlled-reopen-preserved-refusal', {
          kind: recovery.kind,
          original: recovery.original,
          sessionId,
          requestId,
          rejectedBefore,
          rejectedAfter,
          rejectedConversationId: recovery.conversationId,
          newConversationId: binding.conversationId,
          newPhysicalCalls: requests.length,
          originalNotAutoReplayed: true,
        });
      }
    } finally {
      db.close();
    }
    if (mode.kind !== 'handler-failure' && handlerFailures.length)
      throw new AggregateError(handlerFailures, 'TEST unexpected HTTP fixture failure');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // HTTP handlers ordinary-end500. Join the actual native turn even if a
    // fixture assertion failed; teardown cannot race this retained promise.
    if (observed) {
      terminal = await observed;
      turnJoined = true;
    }
    evidence(mode.kind + '-outcome', {
      projectPath,
      identity: work,
      sessionId,
      requestId,
      requests,
      responses,
      endedStatuses,
      nativeEvents,
      mutation,
      initialHandlerError:
        mode.kind === 'handler-failure' ? errorFact(initialHandlerError) : undefined,
      handlerFailures: handlerFailures.map(errorFact),
      turnJoined,
      terminal:
        terminal?.status === 'rejected'
          ? { status: terminal.status, error: errorFact(terminal.error) }
          : terminal,
      failure: errorFact(failure),
    });
  }
}
it('real registered project owner reaches native HTTP main with canonical binding and settled TEST usage', async () => {
  await runOwnerHttp();
});
it('controlled historical refusal cold reopens with a distinct explicit original and unchanged old rows', async () => {
  await runOwnerHttp({ kind: 'recovery', seed: historical });
});
it('actual persisted owner drift denies native default gateway admission with zero HTTP and no new hold', async () => {
  await runOwnerHttp({ kind: 'drift' });
});
it('ordinary HTTP500 handler failure joins the actual native terminal before normal teardown', async () => {
  _setGatewayRetryPolicyForTest({ delaysMs: Array(DEFAULT_TRANSIENT_MAX_RETRIES).fill(10) });
  try {
    await runOwnerHttp({ kind: 'handler-failure' });
  } finally {
    _setGatewayRetryPolicyForTest(null);
  }
}, 30_000);
it('following ordinary native HTTP run remains isolated after handler failure', async () => {
  await runOwnerHttp({ kind: 'after-handler' });
});

const invalidSeeds: Array<[string, (seed: RefusalSeed) => unknown]> = [
  ...[null, false, 0, '', 'seed', [], {}].map(
    (value, index): [string, (seed: RefusalSeed) => unknown] => [
      `primitive-or-empty-${index}`,
      () => value,
    ],
  ),
  ['partial', (seed) => ({ projectPath: seed.projectPath })],
  ['empty-rows', (seed) => ({ ...seed, rows: {} })],
  ['empty-authority', (seed) => ({ ...seed, rows: { ...seed.rows, closure_pi_authority: [] } })],
  ['empty-mapping', (seed) => ({ ...seed, rows: { ...seed.rows, closure_pi_session_map: [] } })],
  ['empty-conversation', (seed) => ({ ...seed, rows: { ...seed.rows, conversations: [] } })],
  [
    'partial-authority',
    (seed) => ({
      ...seed,
      rows: {
        ...seed.rows,
        closure_pi_authority: [{ ...seed.rows.closure_pi_authority[0], input_revision: undefined }],
      },
    }),
  ],
  ['missing-table', (seed) => ({ ...seed, rows: { ...seed.rows, tasks: undefined } })],
  ['extra-table', (seed) => ({ ...seed, rows: { ...seed.rows, intruder: [] } })],
  [
    'native-input-present',
    (seed) => ({ ...seed, rows: { ...seed.rows, submissions: [{ id: 1 }] } }),
  ],
  [
    'foreign-mapping',
    (seed) => ({
      ...seed,
      rows: {
        ...seed.rows,
        closure_pi_session_map: [
          { ...seed.rows.closure_pi_session_map[0], business_id: 'foreign' },
        ],
      },
    }),
  ],
  ['foreign-owner', (seed) => ({ ...seed, identity: { ...seed.identity, workId: 'foreign' } })],
  ['missing-identity', (seed) => ({ ...seed, identity: undefined })],
  ['empty-old-prompt', (seed) => ({ ...seed, original: { ...seed.original, userContent: '' } })],
  [
    'oversized-old-prompt',
    (seed) => ({ ...seed, original: { ...seed.original, userContent: 'x'.repeat(4097) } }),
  ],
];
it.each(invalidSeeds)(
  'refusal seed rejects %s without executing a fresh fallback',
  async (_name, mutate) => {
    const before = getDb().prepare('SELECT count(*) AS count FROM projects').get();
    await expect(runOwnerHttp({ kind: 'recovery', seed: mutate(historical) })).rejects.toThrow();
    expect(getDb().prepare('SELECT count(*) AS count FROM projects').get()).toEqual(before);
  },
);
it('refusal seed requires actual retained rows and current matching project identity', () => {
  expect(() =>
    validateRefusalSeed(historical, { ...historical.identity, registryId: 'foreign' }),
  ).toThrow('does not match');
  const absent = structuredClone(historical);
  absent.conversationId = '999999';
  absent.rows.closure_pi_session_map[0].conversation_id = absent.conversationId;
  absent.rows.closure_pi_authority[0].scope_id = absent.conversationId;
  absent.rows.conversations[0].id = 999999;
  absent.rows.conversations[0].record = JSON.stringify({ id: 999999 });
  expect(() => validateRefusalSeed(absent, actualIdentity(absent.projectPath))).toThrow(
    'does not match',
  );
  expect(Object.keys(historical.rows).sort()).toEqual([...refusalTables].sort());
});
it('canonical refusal row comparison ignores order while preserving duplicate multiplicity', () => {
  const a = { id: 1, record: 'a' },
    b = { record: 'b', id: 2 };
  expect(stableRows({ rows: [a, b, a] })).toEqual(
    stableRows({ rows: [a, a, { id: 2, record: 'b' }] }),
  );
  expect(stableRows({ rows: [a, b, a] })).not.toEqual(stableRows({ rows: [a, b] }));
});
it('exact loopback fetch permits string URL Request and rejects foreign values before wire', async () => {
  const wires: string[] = [];
  const server = createServer((request, response) => {
    wires.push(request.url!);
    response.end('TEST guard');
  });
  await listenLoopback(server);
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('TEST missing guard server');
  const endpoint = `http://127.0.0.1:${address.port}`,
    target = `${endpoint}/v1/chat/completions`,
    guarded = exactLoopbackFetch(endpoint, globalThis.fetch);
  for (const value of [target, new URL(target), new Request(target)])
    expect(await (await guarded(value)).text()).toBe('TEST guard');
  for (const value of [
    `${target}?foreign=1`,
    new URL(`${endpoint}/foreign`),
    new Request('http://127.0.0.1:1/v1/chat/completions'),
  ])
    expect(() => guarded(value)).toThrow('egress denied');
  expect(wires).toEqual(Array(3).fill('/v1/chat/completions'));
  evidence('exact-egress', {
    acceptedTypes: ['string', 'URL', 'Request'],
    foreignTypesRejected: 3,
    physicalWires: wires,
  });
});
it('loopback listen rejects one-shot bind errors and removes its listeners on success and failure', async () => {
  const occupied = createServer();
  await listenLoopback(occupied);
  servers.push(occupied);
  expect(occupied.listenerCount('error')).toBe(0);
  const address = occupied.address();
  if (!address || typeof address === 'string') throw new Error('TEST missing occupied server');
  const failed = createServer(),
    once = vi.spyOn(failed, 'once');
  await expect(listenLoopback(failed, address.port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
  const ownedListening = once.mock.calls.find(([event]) => String(event) === 'listening')?.[1];
  expect(ownedListening).toBeDefined();
  expect(failed.listening).toBe(false);
  expect(failed.listenerCount('error')).toBe(0);
  expect(failed.listeners('listening')).not.toContain(ownedListening);
  // Node's own listen bookkeeping listener is retained; this fixture removes
  // exactly the error/ready callbacks it installed.
  evidence('listen-error', {
    rejectedCode: 'EADDRINUSE',
    ownedReadyRemoved: true,
    errorListeners: failed.listenerCount('error'),
    retainedNodeListeners: failed.listeners('listening').map((listener) => listener.name),
  });
});

function authorityFixture(global = false, legacy = false) {
  const root = mkdtempSync(path.join(tmpdir(), 'TEST-owner-authority-'));
  const adapter = BetterSqliteAdapter.open(path.join(root, 'native.sqlite'));
  adapters.push(adapter);
  adapter.transactionSync((tx) => applyClosurePiHostSchema(tx, 1));
  const projectPath = path.join(root, 'project');
  const project = {
    kind: 'project' as const,
    projectPath,
    workId: 'TEST-work',
    registryId: '10001',
  };
  const material = {
    kind: 'global-materials' as const,
    storeId: randomUUID(),
    libraryId: randomUUID(),
    libraryGeneration: 1,
    rootBindingRevision: 1,
  };
  const ownerScope: PiNativeOwnerScope = global ? material : project;
  const authority = new ClosurePiAuthority(adapter, {
    defaultActor: 'TEST-owner',
    ...(global ? {} : { defaultProjectPath: projectPath }),
    ...(legacy ? {} : { defaultOwnerScope: ownerScope }),
  });
  authority.setAuthority({
    scope: 'conversation',
    scopeId: '1',
    actor: 'TEST-owner',
    projectPath: global ? null : projectPath,
    permissions: ['readonly'],
    ...(legacy ? {} : { ownerScope }),
  });
  const query = {
    actor: 'TEST-owner',
    ...(global ? {} : { expectedProjectPath: projectPath }),
    ...(legacy ? {} : { expectedOwnerScope: ownerScope }),
  };
  const verdict = adapter.transactionSync((tx) =>
    authority.adjudicateInTx(tx, 'conversation', '1', query),
  );
  if (!verdict.ok) throw new Error('TEST actual owner authority refused');
  const row = () =>
    adapter.transactionSync(
      (tx) =>
        tx.getSync<Record<string, unknown>>(
          "SELECT * FROM closure_pi_authority WHERE scope='conversation' AND scope_id='1'",
        )!,
    );
  const update = (value: string | null) =>
    adapter.transactionSync((tx) =>
      tx.runSync(
        "UPDATE closure_pi_authority SET owner_scope_json=? WHERE scope='conversation' AND scope_id='1'",
        value,
      ),
    );
  return {
    root,
    adapter,
    authority,
    projectPath,
    project,
    material,
    ownerScope,
    binding: verdict.binding,
    row,
    update,
    query,
  };
}

it('project authority snapshot preserves canonical scope and unchanged submission representation', () => {
  const test = authorityFixture(),
    snapshot = captureExternalAuthoritySnapshot(test.binding);
  expect(snapshot.ownerScope).toEqual(test.ownerScope);
  expect(externalAuthorityMatches(snapshot, test.binding)).toBe(true);
  expect(externalAuthorityRowMatches(snapshot, test.row())).toBe(true);
  const reordered = {
    ...test.binding,
    ownerScope: {
      registryId: test.project.registryId,
      workId: test.project.workId,
      projectPath: test.projectPath,
      kind: 'project' as const,
    },
  };
  expect(canonicalJsonHash(captureExternalAuthoritySnapshot(reordered) as Json)).toBe(
    canonicalJsonHash(snapshot as Json),
  );
  const binding = nativeSubmissionBinding(
    '1',
    'TEST-request',
    'TEST-full-payload',
    test.binding,
    undefined,
    123,
  );
  expect(binding.authority.ownerScope).toEqual(test.ownerScope);
  expect(binding.ownerScope).toEqual(test.ownerScope);
  evidence('canonical-project', {
    snapshot,
    binding,
    row: test.row(),
    snapshotHash: canonicalJsonHash(snapshot as Json),
    bindingHash: nativeSourceHash(binding),
  });
});

it('valid legacy project snapshot remains unchanged with absent or null owner column', () => {
  const test = authorityFixture(false, true),
    snapshot = captureExternalAuthoritySnapshot(test.binding);
  const expected = {
    version: 1,
    scope: 'conversation',
    scopeId: '1',
    actor: test.binding.actor,
    projectPath: test.binding.projectPath,
    inputRevision: test.binding.inputRevision,
    cancelGeneration: test.binding.cancelGeneration,
    basisEpoch: test.binding.basisEpoch,
    permissions: test.binding.permissions,
    revisions: test.binding.revisions,
  };
  expect(JSON.stringify(snapshot)).toBe(JSON.stringify(expected));
  expect(snapshot).not.toHaveProperty('ownerScope');
  expect(externalAuthorityRowMatches(snapshot, test.row())).toBe(true);
  const { owner_scope_json: _owner, ...priorRow } = test.row();
  expect(externalAuthorityRowMatches(snapshot, priorRow)).toBe(true);
  evidence('legacy-project', { snapshot, row: test.row(), priorRow });
});

it.each(['workId', 'registryId', 'projectPath'] as const)(
  'persistent project %s drift cannot match the issued external owner',
  (key) => {
    const test = authorityFixture(),
      snapshot = captureExternalAuthoritySnapshot(test.binding);
    test.update(JSON.stringify({ ...test.project, [key]: 'TEST-foreign' }));
    expect(externalAuthorityRowMatches(snapshot, test.row())).toBe(false);
    const verdict = test.adapter.transactionSync((tx) =>
      test.authority.adjudicateInTx(tx, 'conversation', '1', test.query),
    );
    expect(verdict).toMatchObject({ ok: false, code: 'wrong-owner-scope' });
  },
);

it.each([
  'malformed-json',
  'null-scope',
  'missing-work',
  'extra-owner-key',
  'global-materials',
] as const)('damaged or foreign owner %s refuses without weakening native storage', (fault) => {
  const test = authorityFixture(),
    snapshot = captureExternalAuthoritySnapshot(test.binding);
  const values = {
    'malformed-json': '{',
    'null-scope': null,
    'missing-work': JSON.stringify({
      kind: 'project',
      projectPath: test.projectPath,
      registryId: '10001',
    }),
    'extra-owner-key': JSON.stringify({ ...test.project, intruder: true }),
    'global-materials': JSON.stringify(test.material),
  };
  if (fault === 'malformed-json') {
    const before = test.row();
    expect(() => test.update(values[fault])).toThrow('CHECK constraint failed');
    expect(test.row()).toEqual(before);
    // Native CHECK prevents these bytes persisting. The reader fixture separately
    // qualifies its fail-closed path for an unreadable row; no stored damage is claimed.
    expect(
      externalAuthorityRowMatches(snapshot, { ...before, owner_scope_json: values[fault] }),
    ).toBe(false);
    evidence('malformed-owner-control', {
      nativeCheckRefused: true,
      rowUnchanged: true,
      readerFixtureRejected: true,
    });
  } else {
    test.update(values[fault]);
    expect(externalAuthorityRowMatches(snapshot, test.row())).toBe(false);
  }
});

it('strict snapshot rejects unknown extras and mismatched project path without dropping proof', () => {
  const test = authorityFixture(),
    snapshot = captureExternalAuthoritySnapshot(test.binding);
  for (const value of [
    { ...snapshot, intruder: true },
    { ...snapshot, ownerScope: { ...test.project, intruder: true } },
    { ...snapshot, ownerScope: { ...test.project, projectPath: 'TEST-foreign' } },
    { ...snapshot, ownerScope: { ...test.project, workId: '' } },
  ])
    expect(externalAuthoritySnapshotSchema.safeParse(value).success).toBe(false);
});

it('global native authority retains exact store library generation and root revision checks', () => {
  const test = authorityFixture(true);
  for (const key of ['storeId', 'libraryId', 'libraryGeneration', 'rootBindingRevision'] as const) {
    const changed = {
      ...test.material,
      [key]: typeof test.material[key] === 'number' ? 2 : 'TEST-foreign',
    };
    const verdict = test.adapter.transactionSync((tx) =>
      test.authority.adjudicateInTx(tx, 'conversation', '1', {
        actor: 'TEST-owner',
        expectedOwnerScope: changed,
      }),
    );
    expect(verdict).toMatchObject({ ok: false, code: 'wrong-owner-scope' });
  }
  expect(
    test.adapter.transactionSync((tx) =>
      test.authority.adjudicateInTx(tx, 'conversation', '1', test.query),
    ),
  ).toMatchObject({ ok: true });
  expect(() => captureExternalAuthoritySnapshot(test.binding)).toThrow(); // This external carrier is project-only, as before.
});

it('global and malformed owners cannot be recast as external project snapshots', () => {
  const test = authorityFixture(),
    snapshot = captureExternalAuthoritySnapshot(test.binding);
  expect(
    externalAuthoritySnapshotSchema.safeParse({ ...snapshot, ownerScope: test.material }).success,
  ).toBe(false);
  expect(
    externalAuthoritySnapshotSchema.safeParse({
      ...snapshot,
      projectPath: null,
      ownerScope: test.material,
    }).success,
  ).toBe(false);
});
