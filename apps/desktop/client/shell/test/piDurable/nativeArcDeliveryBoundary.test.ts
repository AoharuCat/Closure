// Characterization of an absent persisted fact. This does not qualify Arc output.
import { afterAll, expect, it, vi } from 'vitest';
import '../../main/ipc/modelGatewayIpc';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import Database from 'better-sqlite3';
import type {
  ArcAuditResult,
  ModelConfig,
  PiNativeChildInput,
  PiNativeToolExecute,
  PiNativeToolSpec,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument, saveProject } from '../../main/sync';

const fixture = vi.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const paths = process.getBuiltinModule('node:path');
  const parent = process.env.NATIVE_ARC_TEST_ROOT ?? process.getBuiltinModule('node:os').tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(paths.join(parent, 'native-arc-boundary-'));
  return { root, config: undefined as ModelConfig | undefined };
});
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  const redirected = { ...actual, homedir: () => fixture.root };
  return { ...redirected, default: redirected };
});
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

import { setTaskSlotResolver } from '@closure/desktop-agent';
import { closeDb } from '@closure/storage-engine/db';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { arcSummaryHistoryProjection } from '@closure/storage-engine/db/arcSummaryQualification';
import { listLatestArcSummaries } from '../../main/db/arcSummaryRepository';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { chapterReadHandler } from '../../main/ipc/toolHandlers/chapterHandlers';
import { recordArcAuditHandler } from '../../main/ipc/toolHandlers/arcLedgerHandlers';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { currentNativeToolOccurrence } from '../../main/runtime/piDurable/nativeOperationTool';
import { qualifyNativeOriginalAnswer } from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestWitness';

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

afterAll(async () => {
  // Join actual owned resources. Retain all fixture data and failures.
  try {
    if (host) await host.close();
  } finally {
    try {
      if (server)
        await new Promise<void>((resolve, reject) =>
          server!.close((error) => (error ? reject(error) : resolve())),
        );
    } finally {
      closeDb();
      setTaskSlotResolver(undefined);
      if (project) revokePath(project);
    }
  }
});

it('actual completed native children and retained source receipts do not identify complete physical input membership', async () => {
  mkdirSync(fixture.root, { recursive: true });
  project = path.join(fixture.root, 'registered-work');
  mkdirSync(path.join(project, 'chapters'), { recursive: true });
  allowPath(project);
  const doc = createEmptyProjectDocument('TEST Arc delivery boundary', 'novel');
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
    arc_registry: {
      beats: [
        {
          id: 'author-plan',
          episodeId: 'ep-one',
          episodeIndex: 0,
          arcRef: 'test-arc',
          arcKind: 'volume',
          action: 'advance',
          note: 'TEST manual plan must remain',
        },
      ],
      version: 1,
    },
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
  const projectBefore = readFileSync(path.join(project, 'project.yaml'));
  const failures: string[] = [];
  let sequence = 0;
  let finished = 0;
  server = createServer((request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks);
      const current = ++sequence;
      const body = JSON.parse(raw.toString('utf8')) as {
        model?: string;
        stream?: boolean;
        messages?: unknown[];
      };
      const requestPath = path.join(fixture.root, `HTTP-${current}.request.bin`);
      writeFileSync(requestPath, raw);
      const fact: Record<string, unknown> = {
        sequence: current,
        method: request.method,
        url: request.url,
        requestPath,
        requestSha256: sha(raw),
        model: body.model,
        stream: body.stream,
        requestComplete: request.complete,
        responseFinished: false,
      };
      rows.push(fact);
      if (
        request.method !== 'POST' ||
        request.url !== '/v1/chat/completions' ||
        body.model !== ref.modelId ||
        body.stream !== false ||
        current > 6
      )
        throw new Error(`unexpected TEST request ${current}`);
      const chapter = current === 2 || current === 5 ? 'one' : current === 3 ? 'two' : undefined;
      const result = {
        id: `TEST-${current}`,
        object: 'chat.completion',
        model: ref.modelId,
        choices: [
          {
            index: 0,
            message: chapter
              ? {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: `TEST-read-${current}`,
                      type: 'function',
                      function: {
                        name: 'chapter_read',
                        arguments: JSON.stringify({ chapterId: chapter }),
                      },
                    },
                  ],
                }
              : {
                  role: 'assistant',
                  content: current === 1 ? 'TEST original operation plan' : JSON.stringify(audit),
                },
            finish_reason: chapter ? 'tool_calls' : 'stop',
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 7, total_tokens: 11 },
      };
      const serialized = JSON.stringify(result);
      const responsePath = path.join(fixture.root, `HTTP-${current}.response.bin`);
      writeFileSync(responsePath, serialized);
      Object.assign(fact, {
        responsePath,
        responseSha256: sha(serialized),
        usage: { label: 'TEST/local synthetic cost', totalTokens: 11 },
      });
      response.once('finish', () => {
        fact.responseFinished = true;
        finished++;
      });
      response.once('close', () => {
        fact.responseClosed = true;
        fact.earlyClose = !response.writableFinished;
      });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(serialized);
    })().catch((error) => {
      failures.push(error instanceof Error ? error.message : String(error));
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: failures.at(-1) } }));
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
  if (!address || typeof address === 'string') throw new Error('TEST peer address unavailable');
  fixture.config = {
    keys: [
      {
        id: ref.keyId,
        name: 'Public synthetic TEST peer',
        protocol: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        apiKey: 'public-TEST-only',
        streamingDisabled: true,
        models: [{ id: ref.modelId, alias: 'TEST Arc', capability: 'text', enabled: true }],
      },
    ],
  };
  setTaskSlotResolver(() => ({ ...ref, thinking: 'off' }));
  const roles = {
    plan: {
      slot: 'plan-review' as const,
      maxOutputTokens: 512,
      generation: { responseMode: 'json' as const },
      permissionMode: 'readonly',
      toolCandidates: [],
      maxRounds: 1,
    },
    'review-judge': {
      slot: 'review-judge' as const,
      maxOutputTokens: 512,
      generation: { responseMode: 'json' as const },
      permissionMode: 'readonly',
      toolCandidates: [readChapter],
      maxRounds: 5,
    },
  };
  const gateway = createGatewayModels();
  // Finite TEST-only contract fits this tiny synthetic protocol. The original
  // 100000 total budget, actual admission predicate and all runtime limits stay.
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'TEST/private HTTP provider contract',
    contextWindow: 4096,
    maxOutputTokens: 512,
  });
  host = await openClosureDialogueHost({
    projectPath: project,
    actor: 'TEST-main-arc-owner',
    gateway,
    resolveWorkIdentity: () => ({
      namespace: 'project',
      workId: doc.meta.id,
      registryId: registry.projectId,
    }),
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000 }) },
  });
  const capture = captureNativeOperation(
    { projectPath: project, roles, runPlan: { planId: 'TEST-finite-original' } },
    () => ({ ceilingTokens: 100000 }),
  );
  const root = await host.ports.runNativeOperationRoot!({
    projectPath: project,
    source: 'chapter-chain',
    invocationKey: 'TEST-author-arc',
    attempt: 1,
    rootCallKey: 'TEST-original-plan#1',
    capture,
    role: 'plan',
    userContent: 'TEST original author operation; arc spans chapters one and two',
  });
  const execute: PiNativeToolExecute = async (call) => {
    const occurrence = currentNativeToolOccurrence();
    expect(occurrence).toBeDefined();
    expect(call.nativeOccurrence).toEqual(occurrence);
    return chapterReadHandler({
      params: call.args as Record<string, unknown>,
      projectDir: project!,
      sessionId: 'TEST-child',
      abort: new AbortController().signal,
    });
  };
  const child = (id: string): PiNativeChildInput => ({
    projectPath: project!,
    childSessionId: id,
    parentSessionId: root.operation.sessionId,
    requestId: `${id}:request`,
    role: 'arc-audit-agent',
    systemPrompt: 'TEST Arc audit',
    taskPrompt: 'Audit the whole declared two-chapter span',
    operation: {
      ref: root.operation,
      role: 'review-judge',
      source: 'chapter-chain',
      invocationKey: id,
      attempt: 1,
    },
    tools: [readChapter],
    toolCandidates: [readChapter],
    resolveTools: () => [readChapter],
    permissionMode: 'readonly',
    maxRounds: 5,
    abort: new AbortController().signal,
  });
  const full = await host.ports.runNativeChild(child('TEST-full'), execute);
  expect(full.status, JSON.stringify(full)).toBe('completed');
  const partial = await host.ports.runNativeChild(child('TEST-partial'), execute);
  expect(partial.status, JSON.stringify(partial)).toBe('completed');
  expect(full).toMatchObject({ content: JSON.stringify(audit) });
  expect(partial).toMatchObject({ content: JSON.stringify(audit) });
  const receipts = await host.ports.readNativeOperationSourceReceipts!({
    operation: root.operation,
  });
  const readReceipts = receipts.filter((receipt) => receipt.kind === 'native-chapter-source-read');
  expect(readReceipts).toHaveLength(3);
  expect(new Set(readReceipts.map((receipt) => receipt.read.chapterId))).toEqual(
    new Set(['one', 'two']),
  );
  const fullWire = readFileSync(path.join(fixture.root, 'HTTP-4.request.bin'), 'utf8');
  const partialWire = readFileSync(path.join(fixture.root, 'HTTP-6.request.bin'), 'utf8');
  expect(fullWire).toContain(chapterText.one);
  expect(fullWire).toContain(chapterText.two);
  expect(partialWire).toContain(chapterText.one);
  expect(partialWire).not.toContain(chapterText.two);
  await host.close();
  host = undefined;
  const db = new Database(path.join(project, '.closure/runtime/pi-durable.sqlite'), {
    readonly: true,
    fileMustExist: true,
  });
  const originalFacts: unknown[] = [];
  try {
    for (const id of ['TEST-full', 'TEST-partial']) {
      const mapping = db
        .prepare(
          "SELECT conversation_id FROM closure_pi_session_map WHERE business_id=? AND map_kind='child'",
        )
        .get(id) as { conversation_id: string };
      expect(mapping).toBeDefined();
      const submission = JSON.parse(
        (
          db
            .prepare('SELECT record FROM submissions WHERE conversation_id=? AND request_id=?')
            .get(Number(mapping.conversation_id), `${id}:request`) as {
            record: string;
          }
        ).record,
      );
      const answer = JSON.parse(
        (
          db.prepare('SELECT record FROM entries WHERE id=?').get(submission.answer) as {
            record: string;
          }
        ).record,
      );
      const task = JSON.parse(
        (
          db.prepare('SELECT record FROM tasks WHERE id=?').get(answer.byTaskId) as {
            record: string;
          }
        ).record,
      );
      const qualified = qualifyNativeOriginalAnswer({
        conversationId: mapping.conversation_id,
        originalRequestId: `${id}:request`,
        submission,
        answer,
        task,
      });
      const attempts = db
        .prepare(
          'SELECT status,outcome_json FROM closure_pi_attempts WHERE conversation_id=? ORDER BY rowid',
        )
        .all(mapping.conversation_id) as { status: string; outcome_json: string }[];
      expect(attempts.length).toBeGreaterThan(0);
      for (const row of attempts) {
        const outcome = JSON.parse(row.outcome_json);
        expect(row.status).toBe('settled');
        expect(Object.keys(outcome.nativeInputOrigin).sort()).toEqual(
          [
            'version',
            'conversationId',
            'taskId',
            'requestId',
            'submissionId',
            'inputEntryId',
            'bindingHash',
            'inputEntryHash',
          ].sort(),
        );
      }
      originalFacts.push({ id, mapping, submission, answer, task, qualified, attempts });
    }
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM closure_pi_occurrences WHERE tool_id='chapter_read' AND status='confirmed'",
        )
        .get(),
    ).toEqual({ n: 3 });
  } finally {
    db.close();
  }
  // Exercise the actual writer and cold repository, retaining their honest negative boundary.
  const recorded = await recordArcAuditHandler({
    params: { auditKind: 'closure', result: audit },
    projectDir: project,
    sessionId: 'TEST-original-caller',
    abort: new AbortController().signal,
  });
  expect(recorded.metadata).toMatchObject({ recorded: true, qualified: false });
  closeDb();
  const history = arcSummaryHistoryProjection(listLatestArcSummaries(registry.projectId));
  expect(history).toMatchObject({ qualified: false, count: 0, summaries: [], historyCount: 1 });
  expect(readFileSync(path.join(project, 'project.yaml'))).toEqual(projectBefore);
  expect(sequence).toBe(6);
  expect(finished).toBe(6);
  expect(failures).toEqual([]);
  expect(
    rows.every(
      (row) =>
        row.requestComplete === true && row.responseFinished === true && row.earlyClose !== true,
    ),
  ).toBe(true);
  writeFileSync(
    path.join(fixture.root, 'NATIVE-BOUNDARY.json'),
    JSON.stringify(
      {
        scope:
          'actual native child materialization characterization; NOT original Arc producer qualification',
        full,
        partial,
        originalFacts,
        receipts,
        http: rows,
        failures,
        recorded,
        history,
        originalProjectSha256: sha(projectBefore),
        currentProjectSha256: sha(readFileSync(path.join(project, 'project.yaml'))),
        functionalArcQualification: false,
      },
      null,
      2,
    ),
  );
});
