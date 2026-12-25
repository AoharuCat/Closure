import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  nativeReadContextSchema,
  type NativeDialoguePorts,
  type NativeReadContext,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
const fixtureScope = vi.hoisted(() => ({
  current: {
    projectPath: '',
    parentSessionId: 'chapter-parent',
    nativeExecution: { runId: 'chapter:chapter-parent', nodeId: 'plan-review', attempt: 1 },
  },
}));
vi.mock('../../../../agent/src/runtime/chainNodeScope', () => ({
  currentChainNodeScope: () => ({
    ...fixtureScope.current,
    chainNodeId: fixtureScope.current.nativeExecution.nodeId,
  }),
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../main/ipc/modelGatewayIpc')>();
    const config = {
      keys: ['writer', 'review', 'verify'].map((id) => ({
        id,
        name: id,
        protocol: 'openai-compatible' as const,
        baseUrl: 'https://chapter-fixture.invalid/v1',
        apiKey: 'synthetic',
        models: [{ id: `${id}-native`, alias: id, capability: 'text' as const, enabled: true }],
      })),
    };
    return {
      resolveModel: (ref: { keyId: string; modelId: string }) => actual.resolveModel(ref, config),
      handleGenerateText: async () => {
        throw new Error('real transport forbidden');
      },
      handleGenerateTextStream: async () => {
        throw new Error('real transport forbidden');
      },
    };
  }),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({
    keys: ['writer', 'review', 'verify'].map((id) => ({
      id,
      name: id,
      protocol: 'openai-compatible',
      baseUrl: 'https://chapter-fixture.invalid/v1',
      apiKey: 'synthetic',
      models: [{ id: `${id}-native`, alias: id, capability: 'text', enabled: true }],
    })),
  }),
}));
vi.mock('@closure/shell-core/config/configPathsAndSecrets', () => ({
  encrypt: () => {
    throw new Error('credentials forbidden');
  },
  decrypt: () => {
    throw new Error('credentials forbidden');
  },
}));
vi.mock('@closure/shell-core/core/watchedProjectRegistry', () => ({
  getSenderWatchedProjectDir: () => undefined,
}));
import { setTaskSlotResolver } from '@closure/desktop-agent';
import {
  createNativeChapterOperation,
  NATIVE_CHAPTER_OPERATION,
  NATIVE_CHAPTER_SOURCE_BASIS,
} from '../../../../agent/src/nodes/native-chapter-operation';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../../main/runtime/piDurable/dialogueHost';
import {
  createGatewayModels,
  type GatewayDispatchCall,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { rmBestEffort } from './piDurableFixture';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
} from '../../main/runtime/nativeChapterSourceReceipt';
import { readChapterSource } from '../../main/db/chapterChunkIndexer';
import { chapterReadHandler } from '../../main/ipc/toolHandlers/chapterHandlers';
import { createHash } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
const rootDir = mkdtempSync(join(tmpdir(), 'chapter-original-native-'));
const coldPhase = process.env.ORISON_BOOK_COLD_PHASE;
const hosts: ClosureDialogueHost[] = [];
const writer = { keyId: 'writer', modelId: 'writer-native' };
const review = { keyId: 'review', modelId: 'review-native' };
const verify = { keyId: 'verify', modelId: 'verify-native' };
const messages = (content: string) => [
  { id: 'business-projection', role: 'user' as const, content, createdAt: 1 },
];
const signal = () => new AbortController().signal;
const lookup = {
  id: 'lookup',
  description: 'read source',
  parametersJson: { type: 'object', properties: {} },
  manifestRevision: 'chapter-lookup-v1',
};
const chapterRead = {
  id: 'chapter_read',
  description: 'read the prior chapter',
  parametersJson: {
    type: 'object',
    properties: { chapterId: { type: 'string' } },
    required: ['chapterId'],
    additionalProperties: false,
  },
  manifestRevision: 'chapter-source-read-v1',
};
function fixtureReadContext(
  projectPath: string,
  originalRequestId = 'chapter-budget-original',
): NativeReadContext {
  return nativeReadContextSchema.parse({
    version: 1,
    projectPath,
    sessionId: 'chapter-parent',
    workId: 'budget-work',
    originalRequestId,
    target: { episodeId: 'episode-1', targetOrdinal: 0 },
    presentationOrder: {
      orderedEpisodeIds: ['episode-1'],
      witnessSha256: 'a'.repeat(64),
    },
    h: { kind: 'whole-book-author-plan' },
    t: { kind: 'ordinal-bound', ceiling: 0 },
    pov: { kind: 'author' },
    provenance: { source: 'manual-chapter', manualActionId: originalRequestId },
    contextSha256: 'd'.repeat(64),
  });
}
function sourcePorts(
  host: ClosureDialogueHost,
  readContext?: NativeReadContext,
): NativeDialoguePorts {
  return {
    ...host.ports,
    ...(readContext
      ? {
          readNativeReadContext: async (input) =>
            input.expectedContextSha256 === readContext.contextSha256
              ? { status: 'qualified' as const, context: readContext }
              : { status: 'unavailable' as const, reason: 'source-changed' as const },
        }
      : {}),
    createNativeChapterSourceValidator: async (source) =>
      createNativeChapterSourceValidator({
        ...source,
        readOriginalSourceRevisions: async (input) => {
          if (!host.ports.readNativeOperationSourceRevisions)
            throw new Error('original source port unavailable');
          return host.ports.readNativeOperationSourceRevisions(input);
        },
        readReceipts: async (input) => {
          if (!host.ports.readNativeOperationSourceReceipts)
            throw new Error('source receipt port unavailable');
          return host.ports.readNativeOperationSourceReceipts(input);
        },
      }),
  };
}
function nativeFacts(project: string) {
  const db = new Database(join(project, '.closure', 'runtime', 'pi-durable.sqlite'));
  try {
    const rows = db
      .prepare('SELECT binding_json FROM closure_pi_bindings ORDER BY rowid')
      .all() as Array<{ binding_json: string }>;
    return {
      bindings: rows.map((r) => JSON.parse(r.binding_json)),
      attempts: db
        .prepare('SELECT status,outcome_json FROM closure_pi_attempts ORDER BY rowid')
        .all() as Array<{ status: string; outcome_json: string }>,
    };
  } finally {
    db.close();
  }
}
function recordChildResult(
  name: string,
  project: string,
  operation: unknown,
  result: unknown,
  calls: GatewayDispatchCall[],
) {
  const audit = process.env.ORISON_BOOK_COLD_AUDIT ?? join(rootDir, 'audit');
  mkdirSync(audit, { recursive: true });
  const report = { project, operation, result, calls, facts: nativeFacts(project) };
  writeFileSync(join(audit, `${name}.json`), JSON.stringify(report));
  return JSON.stringify(report);
}
async function fixture(name: string, toolful = false, readSource = false) {
  const project = join(rootDir, name);
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, 'project.yaml'),
    JSON.stringify({ meta: { theme: 'fixture' }, novel: { chapters: [], story_decisions: [] } }),
  );
  fixtureScope.current = {
    projectPath: project,
    parentSessionId: 'chapter-parent',
    nativeExecution: { runId: 'chapter:chapter-parent', nodeId: 'plan-review', attempt: 1 },
  };
  setTaskSlotResolver((slot) =>
    slot === 'writer-draft'
      ? { ...writer, thinking: 'off' }
      : slot === 'writer-selfcheck'
        ? { ...verify, thinking: 'off' }
        : { ...review, thinking: 'off' },
  );
  const writerTools = readSource ? [chapterRead] : toolful ? [lookup] : [];
  const capture = captureNativeOperation(
    {
      projectPath: project,
      roles: {
        'plan-review': { slot: 'plan-review', maxOutputTokens: 64 },
        'writer-draft': {
          slot: 'writer-draft',
          maxOutputTokens: 128,
          toolCandidates: writerTools,
          permissionMode: 'suggest',
          maxRounds: 3,
        },
        'writer-selfcheck': {
          slot: 'writer-selfcheck',
          maxOutputTokens: 64,
          toolCandidates: [],
          permissionMode: 'suggest',
          maxRounds: 2,
        },
        'multi-review': { slot: 'multi-review', maxOutputTokens: 64 },
      },
      runPlan: { planId: 'original-book-plan' },
    },
    () => ({ ceilingTokens: 4096 }),
  );
  const calls: GatewayDispatchCall[] = [];
  let writerCalls = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call): Promise<TextGenerationResponse> => {
      await currentNativePreparationContext()?.assertCurrent();
      calls.push(call);
      const tool =
        (toolful || readSource) && call.payload.ref.keyId === 'writer' && writerCalls++ === 0;
      return {
        model: call.payload.ref.modelId,
        text: tool ? '' : `answer-${call.payload.ref.keyId}`,
        finishReason: tool ? 'tool_use' : 'stop',
        ...(tool
          ? {
              toolCalls: [
                {
                  id: 'writer-lookup',
                  name: readSource ? 'chapter_read' : 'lookup',
                  arguments: readSource ? JSON.stringify({ chapterId: 'prior-1' }) : '{}',
                },
              ],
            }
          : {}),
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      };
    },
  });
  for (const model of [writer, review, verify])
    gateway.setModelHardLimits(model.keyId, model.modelId, {
      version: 1,
      provenance: 'finite-chapter-fixture',
      contextWindow: 256,
      maxOutputTokens: 256,
    });
  const open = async (ceiling = 4096) => {
    const host = await openClosureDialogueHost({
      projectPath: project,
      actor: 'chapter-native-fixture',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: ceiling }) },
    });
    hosts.push(host);
    return host;
  };
  const host = await open();
  const readContext = fixtureReadContext(project);
  const artifacts: Record<string, unknown> = {
    chapter_brief_input: { episodeId: 'episode-1' },
    episode_outlines: [{ id: 'episode-1' }],
    scene_graph: { nodes: [] },
    [NATIVE_CHAPTER_SOURCE_BASIS]: {
      version: 1,
      project: readNativeChapterProjectDocument(project),
      style: { state: 'absent' },
      world: { state: 'absent' },
      priorChapters: [],
    },
  };
  const run = createNativeChapterOperation({
    ports: sourcePorts(host, readContext),
    projectPath: project,
    parentSessionId: 'chapter-parent',
    artifacts,
    control: { capture },
    resuming: false,
  });
  await run.generate(messages('review the real chapter plan'), 'plan system', [], signal(), {
    taskType: 'plan-review',
    invocation: { key: 'plan', attempt: 1 },
  });
  artifacts.read_context = { context: readContext };
  return { project, host, artifacts, readContext, run, calls, open };
}
afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (hosts.length) await hosts.pop()!.close();
});
afterAll(() => rmBestEffort(rootDir));
describe.skipIf(coldPhase !== undefined)(
  'native original chapter budget and cold controls (local fake provider)',
  () => {
    it('cold skip of completed plan work keeps its exact native original and original ceiling', async () => {
      const f = await fixture('cold-skip');
      const checkpoint = JSON.parse(JSON.stringify(f.artifacts)) as Record<string, unknown>;
      await f.host.close();
      setTaskSlotResolver(() => ({ keyId: 'changed-current-config', modelId: 'changed' }));
      const host = await f.open(1);
      fixtureScope.current.nativeExecution.nodeId = 'reader-audit';
      const cold = createNativeChapterOperation({
        ports: sourcePorts(host, f.readContext),
        projectPath: f.project,
        parentSessionId: 'chapter-parent',
        artifacts: checkpoint,
        resuming: true,
      });
      await cold.generate(
        messages('audit next incomplete chapter step'),
        'audit system',
        [],
        signal(),
        { taskType: 'multi-review' },
      );
      expect(f.calls).toHaveLength(2);
      expect(f.calls.map((c) => c.payload.ref)).toEqual([review, review]);
      const facts = nativeFacts(f.project);
      expect(facts.bindings).toHaveLength(2);
      expect(facts.bindings[1].runBudget).toEqual(facts.bindings[0].runBudget);
      expect(facts.bindings[0].runBudget.ceilingTokens).toBe(4096);
      expect(checkpoint[NATIVE_CHAPTER_OPERATION]).toEqual(f.artifacts[NATIVE_CHAPTER_OPERATION]);
    });

    it('full writer tools and verifier use separate frozen models within one native original', async () => {
      const f = await fixture('writer-verifier', true);
      fixtureScope.current.nativeExecution.nodeId = 'draft-writer-agent';
      const writerOperation = await f.run.child('writer-draft');
      const execute = vi.fn(async () => ({ output: 'qualified lookup result' }));
      const writerResult = await f.host.ports.runNativeChild(
        {
          childSessionId: 'native-writer-child',
          parentSessionId: 'chapter-parent',
          projectPath: f.project,
          role: 'draft-writer-agent',
          requestId: 'writer-turn-1',
          systemPrompt: 'write with lookup',
          taskPrompt: 'draft chapter',
          tools: [lookup],
          toolCandidates: [lookup],
          resolveTools: () => [lookup],
          permissionMode: 'suggest',
          abort: signal(),
          maxRounds: 3,
          operation: writerOperation,
        },
        execute,
      );
      expect(
        writerResult.status,
        recordChildResult('writer-result', f.project, writerOperation, writerResult, f.calls),
      ).toBe('completed');
      expect(execute).toHaveBeenCalledOnce();
      const verifierOperation = await f.run.child('writer-selfcheck');
      const verifierResult = await f.host.ports.runNativeChild(
        {
          childSessionId: 'native-verifier-child',
          parentSessionId: 'chapter-parent',
          projectPath: f.project,
          role: 'retrieval-agent',
          requestId: 'verifier-turn-1',
          systemPrompt: 'verify source',
          taskPrompt: 'check draft facts',
          tools: [],
          permissionMode: 'suggest',
          abort: signal(),
          maxRounds: 2,
          operation: verifierOperation,
        },
        execute,
      );
      expect(
        verifierResult.status,
        recordChildResult('verifier-result', f.project, verifierOperation, verifierResult, f.calls),
      ).toBe('completed');
      expect(f.calls.map((c) => c.payload.ref)).toEqual([review, writer, writer, verify]);
      const budgets = nativeFacts(f.project).bindings.map((b) => b.runBudget);
      for (const budget of budgets) expect(budget).toEqual(budgets[0]);
    });

    it('cold cancellation between chapters revokes the exact original without a dummy request or fresh grant', async () => {
      const f = await fixture('cold-cancel');
      await f.host.close();
      const host = await f.open();
      const cold = createNativeChapterOperation({
        ports: host.ports,
        projectPath: f.project,
        parentSessionId: 'chapter-parent',
        artifacts: {},
        resuming: true,
      });
      await cold.cancel('author cancelled book');
      const retry = createNativeChapterOperation({
        ports: sourcePorts(host),
        projectPath: f.project,
        parentSessionId: 'chapter-parent',
        artifacts: f.artifacts,
        resuming: true,
      });
      fixtureScope.current.nativeExecution.nodeId = 'reader-audit';
      await expect(
        retry.generate(messages('late step'), 'system', [], signal(), { taskType: 'multi-review' }),
      ).rejects.toThrow();
      expect(f.calls).toHaveLength(1);
      expect(nativeFacts(f.project).attempts).toHaveLength(1);
    });

    it('chapter source observer preserves the exact default body while hashing the same raw buffer', async () => {
      const project = join(rootDir, 'read-buffer');
      mkdirSync(join(project, 'chapters'), { recursive: true });
      const bytes = Buffer.from('\uFEFF---\r\norder: 1\r\n---\r\n姝ｆ枃\r\n', 'utf8');
      writeFileSync(join(project, 'chapters', 'prior-1.md'), bytes);
      let observed: Buffer | undefined;
      expect(
        readChapterSource(project, 'prior-1', (source) => {
          observed = source;
        }),
      ).toBe(readChapterSource(project, 'prior-1'));
      expect(observed).toEqual(bytes);
      const result = await chapterReadHandler({
        params: { chapterId: 'prior-1' },
        projectDir: project,
        sessionId: 'read-fixture',
        abort: signal(),
      });
      expect(result.output).toBe('---\norder: 1\n---\n姝ｆ枃\n');
      const expectedSha = createHash('sha256').update(bytes).digest('hex');
      expect(result.metadata?.nativeChapterSourceRead).toMatchObject({
        version: 2,
        chapterId: 'prior-1',
        relativePath: 'chapters/prior-1.md',
        sha256: expectedSha,
        source: expect.objectContaining({ sha256: expectedSha }),
      });
      expect(
        readChapterSource(project, 'missing', () => {
          throw new Error('missing must never observe bytes');
        }),
      ).toBeUndefined();
      expect(() =>
        readChapterSource(project, 'prior-1', () => {
          throw new Error('observer failed');
        }),
      ).toThrow('observer failed');
    });

    it.each([false, true])(
      'actual native prior read receipt guards the next paid writer step (external drift=%s)',
      async (drift) => {
        const f = await fixture(`qualified-read-${drift}`, false, true);
        mkdirSync(join(f.project, 'chapters'), { recursive: true });
        const priorPath = join(f.project, 'chapters', 'prior-1.md');
        writeFileSync(priorPath, '\uFEFF鍓嶇珷浜嬪疄\r\n');
        const rawSha = createHash('sha256').update(readFileSync(priorPath)).digest('hex');
        fixtureScope.current.nativeExecution.nodeId = 'draft-writer-agent';
        const operation = await f.run.child('writer-draft');
        const result = await f.host.ports.runNativeChild(
          {
            childSessionId: `writer-read-${drift}`,
            parentSessionId: 'chapter-parent',
            projectPath: f.project,
            role: 'draft-writer-agent',
            requestId: 'writer-read-turn',
            systemPrompt: 'use the actual prior chapter',
            taskPrompt: 'write after reading',
            tools: [chapterRead],
            toolCandidates: [chapterRead],
            resolveTools: () => [chapterRead],
            permissionMode: 'suggest',
            abort: signal(),
            maxRounds: 3,
            operation,
          },
          async (call) => {
            const args = call.args as { chapterId: string };
            const read = await chapterReadHandler({
              params: { chapterId: args.chapterId },
              projectDir: f.project,
              sessionId: 'read-fixture',
              abort: signal(),
            });
            if (drift) writeFileSync(priorPath, 'external replacement\n');
            return read;
          },
        );
        const diagnostics = recordChildResult(
          `prior-read-${drift}`,
          f.project,
          operation,
          result,
          f.calls,
        );
        expect(result.status, diagnostics).toBe(drift ? 'error' : 'completed');
        expect(f.calls, diagnostics).toHaveLength(drift ? 2 : 3);
        if (!drift) {
          const receipts = await f.host.ports.readNativeOperationSourceReceipts!({
            operation: f.run.operation!,
          });
          expect(receipts).toContainEqual(
            expect.objectContaining({
              kind: 'native-chapter-source-read',
              read: expect.objectContaining({ chapterId: 'prior-1', sha256: rawSha }),
            }),
          );
        }
      },
    );

    it('a fresh Electron process resumes the saved chapter original without reminting its budget or model', async () => {
      const f = await fixture('fresh-process');
      const checkpoint = JSON.parse(JSON.stringify(f.artifacts)) as Record<string, unknown>;
      delete checkpoint[NATIVE_CHAPTER_SOURCE_BASIS];
      await f.host.close();
      const config = process.env.ORISON_BOOK_COLD_CONFIG ?? join(process.cwd(), 'vitest.config.ts');
      const audit = process.env.ORISON_BOOK_COLD_AUDIT ?? join(rootDir, 'audit');
      mkdirSync(audit, { recursive: true });
      const packetPath = join(rootDir, 'cold-packet.json');
      const receiptPath = join(rootDir, 'cold-receipt.json');
      writeFileSync(packetPath, JSON.stringify({ project: f.project, artifacts: checkpoint }));
      const argv = [
        join(process.cwd(), 'node_modules/vitest/vitest.mjs'),
        'run',
        '--config',
        config,
        '--maxWorkers=1',
        'test/piDurable/nativeChapterBudget.test.ts',
        '--reporter=verbose',
      ];
      // The cold fixture inherits runtime plumbing only; audit never copies credentials.
      const childEnvironment: NodeJS.ProcessEnv = Object.fromEntries(
        [
          'SystemRoot',
          'SYSTEMROOT',
          'WINDIR',
          'TEMP',
          'TMP',
          'TMPDIR',
          'HOME',
          'PATH',
          'ELECTRON_RUN_AS_NODE',
        ].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])),
      );
      Object.assign(childEnvironment, {
        CLOSURE_TEST_LANE: 'heavy',
        VITEST_MAX_WORKERS: '1',
        ORISON_BOOK_COLD_CONFIG: config,
        ORISON_BOOK_COLD_AUDIT: audit,
        ORISON_BOOK_COLD_PHASE: 'reader',
        ORISON_BOOK_COLD_PACKET: packetPath,
        ORISON_BOOK_COLD_RECEIPT: receiptPath,
      });
      writeFileSync(
        join(audit, 'fresh-child-pre-effect.json'),
        JSON.stringify({
          executable: process.execPath,
          argv,
          cwd: process.cwd(),
          config,
          audit,
          packetPath,
          receiptPath,
          environment: childEnvironment,
          reads: [process.cwd(), config, packetPath],
          writes: [f.project, receiptPath, audit, process.env.TMP],
          network: false,
          credentials: false,
          globalConfiguration: false,
          installation: false,
          rebuild: false,
          app: false,
          child:
            process.platform === 'win32'
              ? {
                  executable: join(
                    (process.env.SystemRoot ?? process.env.SYSTEMROOT)!,
                    'System32/WindowsPowerShell/v1.0/powershell.exe',
                  ),
                  purpose: 'readonly exact child CIM birth',
                  profile: false,
                }
              : {
                  executable: 'ps',
                  purpose: 'readonly exact child POSIX ps birth',
                  profile: false,
                },
        }),
      );
      const start = Date.now();
      const child = spawn(process.execPath, argv, {
        cwd: process.cwd(),
        windowsHide: true,
        env: childEnvironment,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (data) => {
        stdout += String(data);
      });
      child.stderr!.on('data', (data) => {
        stderr += String(data);
      });
      const finished = new Promise<number | null>((resolve, reject) => {
        const timeout = setTimeout(() => {
          child.kill();
          reject(new Error('fresh-process fixture exceeded 90 seconds'));
        }, 90_000);
        child.once('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        child.once('exit', (code) => {
          clearTimeout(timeout);
          resolve(code);
        });
      });
      let birth: unknown;
      try {
        if (process.platform === 'win32') {
          birth = JSON.parse(
            execFileSync(
              join(
                (process.env.SystemRoot ?? process.env.SYSTEMROOT)!,
                'System32/WindowsPowerShell/v1.0/powershell.exe',
              ),
              [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                `Get-CimInstance Win32_Process -Filter 'ProcessId = ${child.pid}' | Select-Object ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine | ConvertTo-Json -Compress`,
              ],
              { encoding: 'utf8', windowsHide: true, env: childEnvironment },
            ),
          );
        } else {
          const psOut = execFileSync('ps', ['-p', String(child.pid), '-o', 'pid=,ppid=,args='], {
            encoding: 'utf8',
            timeout: 10_000,
          }).trim();
          const match = psOut.match(/^\s*(\d+)\s+(\d+)\s*(.*)$/);
          birth = match
            ? {
                ProcessId: Number(match[1]),
                ParentProcessId: Number(match[2]),
                CommandLine: match[3],
              }
            : undefined;
        }
        if (!birth) throw new Error('fresh-process birth was not observed');
        expect(birth).toMatchObject({ ProcessId: child.pid, ParentProcessId: process.pid });
      } catch (error) {
        child.kill();
        await finished;
        throw error;
      }
      const exitCode = await finished;
      writeFileSync(
        join(audit, 'fresh-child-lifecycle.json'),
        JSON.stringify({
          executable: process.execPath,
          argv,
          cwd: process.cwd(),
          birth,
          start,
          end: Date.now(),
          exitCode,
          stdout,
          stderr,
        }),
      );
      expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
      const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
      writeFileSync(join(audit, 'fresh-child-native-receipt.json'), JSON.stringify(receipt));
      expect(receipt).toMatchObject({
        pid: child.pid,
        abi: process.versions.modules,
        node: process.versions.node,
        original: checkpoint[NATIVE_CHAPTER_OPERATION],
        model: review,
        ceiling: 4096,
        paidCalls: 1,
      });
      expect(f.calls).toHaveLength(1);
    }, 180_000);
  },
);

describe.skipIf(coldPhase !== 'reader')('fresh process exact chapter checkpoint reader', () => {
  it('uses only the saved original and frozen source/model/budget', async () => {
    expect(Number(process.versions.modules)).toBeGreaterThanOrEqual(145);
    const packet = JSON.parse(readFileSync(process.env.ORISON_BOOK_COLD_PACKET!, 'utf8')) as {
      project: string;
      artifacts: Record<string, unknown>;
    };
    fixtureScope.current = {
      projectPath: packet.project,
      parentSessionId: 'chapter-parent',
      nativeExecution: { runId: 'chapter:chapter-parent', nodeId: 'reader-audit', attempt: 1 },
    };
    setTaskSlotResolver(() => ({ keyId: 'changed-current-config', modelId: 'changed' }));
    const calls: GatewayDispatchCall[] = [];
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        await currentNativePreparationContext()?.assertCurrent();
        calls.push(call);
        return {
          model: call.payload.ref.modelId,
          text: 'cold audit answer',
          finishReason: 'stop',
          usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
        };
      },
    });
    gateway.setModelHardLimits(review.keyId, review.modelId, {
      version: 1,
      provenance: 'finite-chapter-fixture',
      contextWindow: 256,
      maxOutputTokens: 256,
    });
    const host = await openClosureDialogueHost({
      projectPath: packet.project,
      actor: 'chapter-native-fixture',
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1 }) },
    });
    hosts.push(host);
    const coldReadContext = (
      packet.artifacts.read_context as { context?: NativeReadContext } | undefined
    )?.context;
    const cold = createNativeChapterOperation({
      ports: sourcePorts(host, coldReadContext),
      projectPath: packet.project,
      parentSessionId: 'chapter-parent',
      artifacts: packet.artifacts,
      resuming: true,
    });
    await cold.generate(
      messages('fresh process remaining chapter step'),
      'audit system',
      [],
      signal(),
      { taskType: 'multi-review' },
    );
    const facts = nativeFacts(packet.project);
    expect(facts.bindings).toHaveLength(2);
    expect(facts.bindings[1].runBudget).toEqual(facts.bindings[0].runBudget);
    expect(calls).toHaveLength(1);
    expect(calls[0].payload.ref).toEqual(review);
    writeFileSync(
      process.env.ORISON_BOOK_COLD_RECEIPT!,
      JSON.stringify({
        pid: process.pid,
        abi: process.versions.modules,
        node: process.versions.node,
        original: packet.artifacts[NATIVE_CHAPTER_OPERATION],
        model: calls[0].payload.ref,
        ceiling: facts.bindings[0].runBudget.ceilingTokens,
        paidCalls: calls.length,
        facts,
      }),
    );
  });
});
