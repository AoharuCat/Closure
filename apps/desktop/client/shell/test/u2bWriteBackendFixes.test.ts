import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEmptyProjectDocument, loadProject, saveProject } from '../main/sync';
import {
  episodeOutlinesSchema,
  type ModelRef,
  type NativeReadContextQuestion,
  type PiNativeLiveToolOccurrence,
  type PiNativeToolCall,
  type PiNativeToolSpec,
} from '@closure/shared-contracts';
import { z } from 'zod';
import {
  executeGrantedTool,
  installGatewayServices,
  registerBuiltinTools,
  registry,
  setTaskSlotResolver,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import { __clearGatewayServicesForTest } from '../../../agent/src/gateway/seam';
import { toolInputJsonSchema } from '../../../agent/src/tool/jsonSchema';

const isolatedRegistry = vi.hoisted(() => ({ dir: '' }));
const ipcHandlers = vi.hoisted(() => new Map<string, (...args: any[]) => any>());

vi.mock('@closure/storage-engine/db/registryStateRoot', async () => {
  const fsMod = await import('node:fs');
  const osMod = await import('node:os');
  const pathMod = await import('node:path');
  return {
    resolveRegistryStateRoot: () => {
      if (!isolatedRegistry.dir) {
        isolatedRegistry.dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'u2b-write-p1-reg-'));
      }
      return isolatedRegistry.dir;
    },
  };
});

vi.mock('electron', () => ({
  app: { getPath: () => isolatedRegistry.dir || tmpdir(), isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openPath: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
      ipcHandlers.set(channel, handler);
    }),
  },
  nativeImage: {
    createFromBuffer: () => {
      throw new Error('unexpected image');
    },
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));

vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));
vi.mock('@closure/shell-core/config/taskModelSlots', () => ({
  readTaskModelSlots: () => undefined,
  readTaskModelPools: () => undefined,
}));
vi.mock('../main/config/userPreferencesStore', () => ({
  readUserPreferencesFromDisk: () => ({}),
}));

vi.mock('../main/ipc/modelGatewayIpc', () => ({
  resolveEmbeddingModel: () => null,
  resolveRerankModel: () => null,
  resolveSummaryModel: () => null,
  enrichSlotAssignment: (value: unknown) => value,
  resolveDefaultNativeModelRef: () => undefined,
  resolveModel: (ref: ModelRef) => ({
    ...ref,
    protocol: 'openai-compatible',
    baseUrl: 'http://owned.invalid',
    apiKey: 'offline',
    capability: 'text',
  }),
  handleGenerateText: () => {
    throw new Error('unexpected provider');
  },
  handleGenerateTextStream: () => {
    throw new Error('unexpected provider');
  },
}));

import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { closeDb, getDb } from '@closure/storage-engine/db';
import {
  ensureProject,
  getProject,
  listProjects,
  normalizeProjectRegistryPath,
} from '@closure/storage-engine/db/projectRepository';
import { createAntigravityAcpMcpHttp } from '@closure/pi-runtime-host/runtime/cliBridge/antigravityAcpMcpHttp';
import {
  openClosureDialogueHost,
  type ClosureDialogueHost,
} from '../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocumentWithSha,
  readNativeChapterWorldSource,
} from '../main/runtime/nativeChapterSourceReceipt';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { chapterListHandler, chapterWriteHandler } from '../main/ipc/toolHandlers/chapterHandlers';
import { extractChapterH1Title } from '../main/ipc/chapterTitleSync';
import { mapStoredChaptersFromDocument, mergeSortedDiskWithStored } from '../main/ipc/projectIpc';
import {
  clearDeferredChaptersMetaSync,
  flushDeferredChaptersMetaSync,
  registerProjectMetaIpc,
  setProjectMetaLeaderRunChecker,
} from '../main/ipc/projectMetaIpc';
import {
  acquireProjectRun,
  isProjectLeaderRunActive,
  sealAgentRunsForRestore,
} from '../main/ipc/agentIpc/runLeaseRegistry';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { createNativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import { enrichNativeSessionPresentation } from '../main/ipc/nativeSessionPresentation';

const tempDirs: string[] = [];
const allowedDirs: string[] = [];
const hosts: ClosureDialogueHost[] = [];
const endpoints: Array<Awaited<ReturnType<typeof createAntigravityAcpMcpHttp>>> = [];

function makeTempProject(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  allowPath(dir);
  allowedDirs.push(dir);
  return dir;
}

const occurrence = (call: PiNativeToolCall): PiNativeLiveToolOccurrence => ({
  kind: 'live-tool',
  sourceMessageId: call.sourceMessageId,
  callId: call.callId,
  callIndex: call.callIndex,
  toolName: call.toolName,
});

const mainFrame = { isDestroyed: () => false };
const mainFrameEvent = {
  sender: {
    id: 1,
    isDestroyed: () => false,
    mainFrame,
  },
  senderFrame: mainFrame,
};

afterEach(async () => {
  setProjectMetaLeaderRunChecker(null);
  setTaskSlotResolver(undefined);
  __clearGatewayServicesForTest();
  while (endpoints.length) await endpoints.pop()!.close();
  while (hosts.length) await hosts.pop()!.close();
  for (const dir of allowedDirs.splice(0)) revokePath(dir);
  closeDb();
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows.
    }
  }
});

afterAll(() => {
  closeDb();
  if (isolatedRegistry.dir) {
    try {
      rmSync(isolatedRegistry.dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
});

describe('Wave U2-B shell backend fixes (P1-1, P1-3, P2-1, P2-4)', () => {
  it('P1-1a: ACP MCP wire compaction preserves selection.hBoundary & selection.pov enums on ask_author and workbench_request_execution across the full builtin catalog', async () => {
    registerBuiltinTools();
    const allTools = registry.all().map((tool) => ({
      name: tool.id,
      description: tool.description,
      inputSchema: toolInputJsonSchema(tool.parameters),
    }));
    const endpoint = await createAntigravityAcpMcpHttp({
      tools: allTools,
      token: randomUUID(),
      assertCurrent: async () => undefined,
      dispatch: async () => ({ ok: true, output: 'ok' }),
      onError: () => undefined,
    });
    endpoints.push(endpoint);

    const response = await fetch(endpoint.serverUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-11-25',
        ...endpoint.headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(200);
    const body = await response.text();
    const json = JSON.parse(
      body.startsWith('{')
        ? body
        : body
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .at(-1)!
            .slice(5),
    );
    const tools = json.result.tools as Array<{ name: string; inputSchema: any }>;

    const askAuthor = tools.find((t) => t.name === 'ask_author');
    expect(askAuthor).toBeDefined();
    expect(
      askAuthor!.inputSchema.properties.readContextChoices.items.properties.selection.properties
        .hBoundary,
    ).toEqual({
      type: 'string',
      enum: ['target-chapter', 'whole-book-author-plan'],
    });
    expect(
      askAuthor!.inputSchema.properties.readContextChoices.items.properties.selection.properties
        .pov,
    ).toEqual({
      type: 'string',
      enum: ['author', 'reader', 'character'],
    });

    const wbExec = tools.find((t) => t.name === 'workbench_request_execution');
    expect(wbExec).toBeDefined();
    expect(
      wbExec!.inputSchema.properties.readContextChoice.properties.selection.properties.hBoundary,
    ).toEqual({
      type: 'string',
      enum: ['target-chapter', 'whole-book-author-plan'],
    });
  });

  it('P1-1b & P1-1c: 0-chapter book supports ask_author(target-chapter) for valid episode_outlines id, actionable unknown-episode diagnostics, and graceful first-chapter readContext under active execution grant', async () => {
    const root = makeTempProject('u2b-rc-zero-ch-');
    const ep1 = 'ep-95ce7270-47e4-4828-b6c7-91dc9061ba84';
    const ep2 = 'ep-f694e194-da2c-44d6-ae32-d2295e825bd9';
    const doc = createEmptyProjectDocument('魔法少女东海帝皇');
    doc.episode_outlines = episodeOutlinesSchema.parse([
      { id: ep1, index: 0, title: '星辉落在旧跑道' },
      { id: ep2, index: 1, title: '帝皇舞步踏碎死域' },
    ]);
    // 0 chapters on disk and in project.yaml (empty novel)
    delete (doc as { novel?: unknown }).novel;
    saveProject(root, doc);
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });

    const model: ModelRef = { keyId: 'owned', modelId: 'bounded' };
    const specs: PiNativeToolSpec[] = [
      { id: 'ask_author', description: 'Ask read scope', parametersJson: { type: 'object' } },
      { id: 'write_chapter', description: 'Write chapter', parametersJson: { type: 'object' } },
    ];
    let step = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        step += 1;
        if (step === 1) {
          return {
            model: 'bounded',
            text: 'Check 0-chapter readContext behavior',
            finishReason: 'tool_use',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            toolCalls: [
              {
                id: 'tc-ask',
                name: 'ask_author',
                arguments: JSON.stringify({
                  question: '确认第 1 章阅读范围',
                  readContextChoices: [
                    {
                      episodeId: ep1,
                      selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
                    },
                  ],
                }),
              },
            ],
          };
        }
        if (step === 2) {
          return {
            model: 'bounded',
            text: 'Attempt typo episodeId',
            finishReason: 'tool_use',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            toolCalls: [
              {
                id: 'tc-ask-typo',
                name: 'ask_author',
                arguments: JSON.stringify({
                  question: 'bad',
                  readContextChoices: [
                    {
                      episodeId: 'ep-95ce7270-47e4-4828-b6c7-91dc061ba84',
                      selection: { version: 1, hBoundary: 'target-chapter', pov: 'author' },
                    },
                  ],
                }),
              },
            ],
          };
        }
        return {
          model: 'bounded',
          text: 'Done',
          finishReason: 'stop',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        };
      },
    });
    gateway.setModelHardLimits('owned', 'bounded', {
      version: 1,
      provenance: 'u2b-rc-test',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    hosts.push(host);

    const operation = { projectPath: root, sessionId: 'S-zero', originalRequestId: 'req-zero-1' };
    const capture = captureNativeAuthorOperation(
      { projectPath: root, permissionMode: 'discussion', tools: specs, roleToolCandidates: {} },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1_000_000 }),
    );

    let discussionRead: unknown;
    let executionEp1Read: unknown;
    let executionEp2Read: unknown;
    let revokedEp1Read: unknown;
    let publishedQuestion: NativeReadContextQuestion | undefined;
    let typoError = '';

    await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: operation.sessionId,
        requestId: operation.originalRequestId,
        userContent: '写第 1 章',
        permissionMode: 'discussion',
        modelRef: model,
        tools: specs,
        operationCapture: capture,
        runPlan: { planId: 'owned' },
        maxRounds: 3,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        const occ = occurrence(call);
        if (call.callId === 'tc-ask-typo') {
          try {
            await host.ports.publishNativeReadContextQuestion!({
              operation,
              toolOccurrence: occ,
              params: call.args,
              questionId: 'read-context:u2b-typo',
              choices: (call.args as { readContextChoices: NativeReadContextQuestion['choices'] })
                .readContextChoices,
            });
          } catch (err) {
            typoError = err instanceof Error ? err.message : String(err);
          }
          return { output: `Error: ${typoError}`, isError: true };
        }
        // 1. In discussion state without answered readContextQuestion -> still unavailable (fail-closed).
        discussionRead = await host.ports.readNativeReadContext!({
          ...operation,
          source: 'ordinary',
          episodeId: ep1,
          toolOccurrence: occ,
        });

        // 2. Grant native workbench execution authority (like author clicking「允许开始」).
        const reqState = await host.ports.requestNativeWorkbenchExecution!({
          projectPath: root,
          sessionId: operation.sessionId,
          id: 'req-exec-ch1',
          text: '允许开始撰写第 1 章',
          expectedRevision: 0,
          scope: {
            taskId: operation.originalRequestId,
            goal: '写第 1 章',
            targets: [{ domain: 'chapter', id: ep1 }],
            toolIds: ['write_chapter', 'chapter_write'],
            termination: { kind: 'task', taskId: operation.originalRequestId },
          },
        });
        await host.ports.answerNativeWorkbenchExecution!({
          projectPath: root,
          sessionId: operation.sessionId,
          id: 'ans-exec-ch1',
          questionId: 'req-exec-ch1',
          text: '允许开始',
          allow: true,
          scope: reqState.question!.proposedScope,
          expectedRevision: reqState.revision,
        });

        // 3. Under active execution grant on 0-chapter book, ordinal 0 (ep1) qualifies cleanly!
        executionEp1Read = await host.ports.readNativeReadContext!({
          ...operation,
          source: 'ordinary',
          episodeId: ep1,
          toolOccurrence: occ,
        });
        // 4. Episode 2 (ordinal 1) STILL fails closed!
        executionEp2Read = await host.ports.readNativeReadContext!({
          ...operation,
          source: 'ordinary',
          episodeId: ep2,
          toolOccurrence: occ,
        });

        // 5. Revoking execution authority immediately revokes the fallback!
        const wbAfterAllow = await host.ports.readNativeWorkbench!({
          projectPath: root,
          sessionId: operation.sessionId,
        });
        await host.ports.revokeNativeWorkbenchExecution!({
          projectPath: root,
          sessionId: operation.sessionId,
          expectedRevision: wbAfterAllow!.revision,
        });
        revokedEp1Read = await host.ports.readNativeReadContext!({
          ...operation,
          source: 'ordinary',
          episodeId: ep1,
          toolOccurrence: occ,
        });

        // 6. ask_author(readContextChoices) with target-chapter on 0-chapter book succeeds for valid ep1!
        publishedQuestion = await host.ports.publishNativeReadContextQuestion!({
          operation,
          toolOccurrence: occ,
          params: call.args,
          questionId: 'read-context:u2b-zero-ch',
          choices: (call.args as { readContextChoices: NativeReadContextQuestion['choices'] })
            .readContextChoices,
        });

        const answer = {
          kind: 'candidate' as const,
          index: 0,
          text: publishedQuestion.candidates[0]!.headline,
        };
        await host.ports.answerNativeReadContextQuestion!({
          projectPath: root,
          sessionId: operation.sessionId,
          ref: publishedQuestion.ref,
          answer,
        });
        return { output: 'selected', metadata: { authorAnswer: answer } };
      },
    );

    expect(discussionRead).toMatchObject({ status: 'unavailable', reason: 'ancestor-unavailable' });
    expect(executionEp1Read).toMatchObject({
      status: 'qualified',
      context: {
        target: { episodeId: ep1, chapterId: '第01章', targetOrdinal: 0 },
        h: { kind: 'chapter-bounded', targetOrdinal: 0, includeTargetPreEdit: true },
        t: { kind: 'unknown', reason: 'author-story-time-unspecified' },
        pov: { kind: 'author' },
        provenance: { source: 'workbench-answer' },
      },
    });
    expect(executionEp2Read).toMatchObject({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });
    expect(revokedEp1Read).toMatchObject({ status: 'unavailable', reason: 'ancestor-unavailable' });
    expect(publishedQuestion?.choices[0]?.episodeId).toBe(ep1);
    expect(typoError).toContain('read-context-unknown-episode');
    expect(typoError).toContain(ep1);
  }, 30_000);

  it('P1-1d: enrichNativeSessionPresentation backfills empty assistant content from succeeded present_result summary', async () => {
    const view = await enrichNativeSessionPresentation(
      {
        id: 'sess-1',
        projectPath: '/tmp/proj',
        messages: [
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-ok',
                name: 'present_result',
                arguments: JSON.stringify({
                  awaiting_intent_confirmation: true,
                  summary: '等待作者确认第 1 章范围。',
                }),
              },
            ],
          },
          {
            role: 'tool',
            content: '已呈现',
            toolResults: [{ toolCallId: 'tc-ok', toolName: 'present_result', isError: false }],
          },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-err',
                name: 'present_result',
                arguments: JSON.stringify({
                  awaiting_intent_confirmation: true,
                  summary: '不应透出的失败摘要',
                }),
              },
            ],
          },
          {
            role: 'tool',
            content: 'Error: rejected',
            toolResults: [{ toolCallId: 'tc-err', toolName: 'present_result', isError: true }],
          },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-interrupted',
                name: 'present_result',
                arguments: JSON.stringify({
                  awaiting_intent_confirmation: true,
                  summary: '中断无结果的摘要不得透出',
                }),
              },
            ],
          },
          {
            role: 'assistant',
            content: '',
            toolCalls: [
              {
                id: 'tc-ok-omitted-flag',
                name: 'present_result',
                arguments: JSON.stringify({
                  awaiting_intent_confirmation: false,
                  summary: '参数兜底摘要',
                }),
              },
            ],
          },
          {
            role: 'tool',
            content: '已呈现',
            toolResults: [
              {
                toolCallId: 'tc-ok-omitted-flag',
                toolName: 'present_result',
                metadata: { presentResult: { summary: '元数据优先摘要' } },
              },
            ],
          },
        ],
      },
      undefined,
    );

    expect(view.messages[0]?.content).toBe('等待作者确认第 1 章范围。');
    expect(view.messages[2]?.content).toBe('');
    expect(view.messages[4]?.content).toBe('');
    expect(view.messages[5]?.content).toBe('元数据优先摘要');
  });

  it('P1-3 & P2-1: chapter_write syncs # H1 title & word_count into project.yaml inside its native receipt without drift, sync-chapters-meta defers during active run & protects H1 title, while external tamper still trips drift', async () => {
    const root = makeTempProject('u2b-drift-title-');
    mkdirSync(path.join(root, 'chapters'), { recursive: true });
    const chapterPath = path.join(root, 'chapters', '第01章.md');
    writeFileSync(chapterPath, '---\norder: 0\n---\n\n# 未命名章节\n', 'utf8');

    const doc = createEmptyProjectDocument('魔法少女东海帝皇');
    doc.novel = {
      chapters: [
        {
          id: '第01章',
          title: '未命名章节',
          sort_order: 0,
          status: 'draft',
          sections: [
            {
              id: '第01章_main',
              sort_order: 0,
              content_file: 'chapters/第01章.md',
              word_count: 6,
            },
          ],
        },
      ],
      story_decisions: [],
    };
    saveProject(root, doc);
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });

    const project = getProject(path.resolve(root))!;
    const beforeDoc = readNativeChapterProjectDocumentWithSha(root);
    const beforeChapter = readNativeConsumedFile(chapterPath, root);
    const basis = {
      version: 1 as const,
      project: beforeDoc.doc,
      document: beforeDoc.source,
      style: { state: 'absent' as const },
      world: {
        state: 'present' as const,
        projectId: project.projectId,
        ...readNativeChapterWorldSource(project.projectId),
      },
      priorChapters: [
        {
          chapterId: '第01章',
          relativePath: 'chapters/第01章.md',
          sha256: createHash('sha256').update(beforeChapter.bytes!).digest('hex'),
          fileSource: beforeChapter.source,
        },
      ],
    };

    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    const model: ModelRef = { keyId: 'owned', modelId: 'bounded' };
    setTaskSlotResolver(() => model);

    const newProse =
      '# 第 1 章 星辉落在旧跑道\n\n黄昏的特雷森旧草地训练场上，东海帝皇轻巧急停，举起蜂蜜特饮。';
    const writeParams = { chapterId: '第01章', content: newProse };
    const writerSpec: PiNativeToolSpec = {
      id: 'chapter_write',
      description: 'Write chapter',
      parametersJson: { type: 'object' },
    };
    const chainSpec: PiNativeToolSpec = {
      id: 'write_chapter',
      description: 'Chapter workflow',
      parametersJson: { type: 'object' },
    };

    let rootCalls = 0;
    let childCalls = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async (call) => {
        if (
          call.payload.request.messages.some(
            (m) => m.role === 'user' && m.content === 'Write ch1 prose.',
          )
        ) {
          childCalls += 1;
          if (childCalls === 1) {
            return {
              model: 'bounded',
              text: 'Writing chapter 1.',
              finishReason: 'tool_use',
              usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
              toolCalls: [
                { id: 'c-write', name: writerSpec.id, arguments: JSON.stringify(writeParams) },
              ],
            };
          }
          return {
            model: 'bounded',
            text: 'Chapter 1 written.',
            finishReason: 'stop',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
          };
        }
        rootCalls += 1;
        if (rootCalls === 1) {
          return {
            model: 'bounded',
            text: 'Start chapter write.',
            finishReason: 'tool_use',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            toolCalls: [
              {
                id: 'c-chain',
                name: chainSpec.id,
                arguments: JSON.stringify({ episodeId: '第01章' }),
              },
            ],
          };
        }
        return {
          model: 'bounded',
          text: 'All done.',
          finishReason: 'stop',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        };
      },
    });
    gateway.setModelHardLimits('owned', 'bounded', {
      version: 1,
      provenance: 'u2b-write-test',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    hosts.push(host);

    const original = { projectPath: root, sessionId: 'S-write', originalRequestId: 'req-write-1' };
    const capture = captureNativeAuthorOperation(
      {
        projectPath: root,
        permissionMode: 'execution',
        tools: [chainSpec],
        roleToolCandidates: { dispatch: [writerSpec] },
      },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1_000_000 }),
    );
    const validator = await createNativeChapterSourceValidator({
      projectPath: root,
      basis,
      readReceipts: (input) => host.ports.readNativeOperationSourceReceipts!(input),
    });

    // Register projectMetaIpc BEFORE the turn so we can also simulate UI `sync-chapters-meta`
    // firing mid-turn immediately after `chapter_write` emits `chapter:changed`!
    ipcHandlers.clear();
    registerProjectMetaIpc();
    const syncHandler = ipcHandlers.get('project:sync-chapters-meta')!;
    let leaderActive = true;
    setProjectMetaLeaderRunChecker(() => leaderActive);
    let yamlBeforeMidTurnSync = '';
    let syncMidTurn: unknown;
    let boundChildOp:
      | Parameters<
          NonNullable<ClosureDialogueHost['ports']['readNativeOperationSourceReceipts']>
        >[0]['operation']
      | undefined;
    let childResult: unknown;

    const turnResult = await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: original.sessionId,
        requestId: original.originalRequestId,
        userContent: '写第 1 章',
        permissionMode: 'execution',
        modelRef: model,
        tools: [chainSpec],
        operationCapture: capture,
        runPlan: { planId: 'owned' },
        maxRounds: 4,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        childResult = await host.ports.runNativeChild(
          {
            projectPath: root,
            childSessionId: 'S-write-child',
            parentSessionId: original.sessionId,
            requestId: 'req-write-child-1',
            role: 'writer',
            systemPrompt: 'Write chapter 1.',
            taskPrompt: 'Write ch1 prose.',
            permissionMode: 'execution',
            tools: [writerSpec],
            maxRounds: 3,
            abort: new AbortController().signal,
            operation: {
              ref: original,
              role: 'dispatch',
              source: 'u2b-chapter-write-test',
              invocationKey: 'u2b-write-1',
              attempt: 1,
              localRoot: true,
              toolOccurrence: occurrence(call),
              sourceRevisions: validator.sourceRevisions,
              validateSource: validator.validateSource,
              onOperationBound: (ref) => {
                boundChildOp = ref;
                validator.bindOperation(ref);
              },
            },
          },
          async (actual) => {
            const effect = await executeGrantedTool({
              toolId: writerSpec.id,
              params: actual.args,
              origin: 'model',
              occurrenceKey: actual.nativeOccurrence!.occurrenceKey,
              begunInvocationId: actual.nativeOccurrence!.occurrenceKey,
              ctx: {
                projectPath: root,
                sessionId: 'S-write-child',
                abort: actual.abort ?? new AbortController().signal,
                nativeOccurrence: actual.nativeOccurrence,
                nativeTurnReference: {
                  sessionId: 'S-write-child',
                  originalRequestId: 'req-write-child-1',
                  toolOccurrence: occurrence(actual),
                },
              },
              tool: {
                id: writerSpec.id,
                description: writerSpec.description,
                parameters: z.object({ chapterId: z.string(), content: z.string() }),
                execute: (params) =>
                  chapterWriteHandler({
                    params,
                    projectDir: root,
                    sessionId: 'S-write-child',
                    abort: actual.abort ?? new AbortController().signal,
                  }),
              },
            });
            // Simulate stale UI firing `project:sync-chapters-meta` right after `chapter:changed` mid-turn!
            yamlBeforeMidTurnSync = readFileSync(path.join(root, 'project.yaml'), 'utf8');
            const midDoc = loadProject(root) as any;
            syncMidTurn = await syncHandler(mainFrameEvent, root, [
              {
                id: '第01章',
                title: '未命名章节',
                sort_order: 0,
                status: 'draft',
                summary: '本轮中途附带的延迟摘要',
                sections: [
                  {
                    id: '第01章_main',
                    sort_order: 0,
                    content_file: 'chapters/第01章.md',
                    word_count: midDoc.novel.chapters[0].sections[0].word_count,
                  },
                ],
              },
            ]);
            return effect;
          },
        );
        return { output: JSON.stringify(childResult) };
      },
    );

    // 1. Both child & root turns COMPLETED cleanly with ZERO `native-source-project-document-drift`!
    expect(turnResult.status).toBe('completed');
    expect(childResult).toMatchObject({ status: 'completed' });
    expect(boundChildOp).toBeDefined();
    expect(syncMidTurn).toEqual({ ok: true });
    expect(readFileSync(path.join(root, 'project.yaml'), 'utf8')).toBe(yamlBeforeMidTurnSync);

    const updatedDoc = loadProject(root) as any;
    expect(updatedDoc.novel.chapters[0].title).toBe('第 1 章 星辉落在旧跑道');
    expect(updatedDoc.novel.chapters[0].sections[0].word_count).toBeGreaterThan(20);
    await expect(validator.validateSource()).resolves.toBeUndefined();

    // 2. chapter_list strips frontmatter and displays the H1 heading instead of `---`.
    const listed = await chapterListHandler({
      params: {},
      projectDir: root,
      sessionId: original.sessionId,
      abort: new AbortController().signal,
    });
    expect(listed.output).toContain('第01章.md: 第 1 章 星辉落在旧跑道');
    expect(listed.output).not.toContain('第01章.md: ---');

    // 3. mergeSortedDiskWithStored and mapStoredChaptersFromDocument upgrade placeholder titles from H1,
    //    while preserving explicit non-placeholder custom titles.
    const mergedPlaceholder = mergeSortedDiskWithStored(
      [
        {
          id: '第01章',
          fileName: '第01章.md',
          title: '第 1 章 星辉落在旧跑道',
          headingTitle: '第 1 章 星辉落在旧跑道',
          contentFile: 'chapters/第01章.md',
          explicitOrder: 0,
          wordCount: 40,
        },
      ],
      [{ id: '第01章', title: '未命名章节', sortOrder: 0, status: 'draft', sections: [] }],
    );
    expect(mergedPlaceholder[0]?.title).toBe('第 1 章 星辉落在旧跑道');

    const mergedCustom = mergeSortedDiskWithStored(
      [
        {
          id: '第01章',
          fileName: '第01章.md',
          title: '第 1 章 星辉落在旧跑道',
          headingTitle: '第 1 章 星辉落在旧跑道',
          contentFile: 'chapters/第01章.md',
          explicitOrder: 0,
          wordCount: 40,
        },
      ],
      [{ id: '第01章', title: '作者自定义章名', sortOrder: 0, status: 'draft', sections: [] }],
    );
    expect(mergedCustom[0]?.title).toBe('作者自定义章名');

    const mappedPlaceholder = mapStoredChaptersFromDocument(
      {
        novel: {
          chapters: [
            {
              id: '第01章',
              title: '未命名章节',
              sort_order: 0,
              sections: [{ id: 's1', sort_order: 0, content_file: 'chapters/第01章.md' }],
            },
          ],
        },
      },
      root,
    );
    expect(mappedPlaceholder[0]?.title).toBe('第 1 章 星辉落在旧跑道');

    // 4. After leader run ends, flushing persists the deferred change while STILL protecting the H1 title!
    leaderActive = false;
    await flushDeferredChaptersMetaSync(root);
    const afterFlushDoc = loadProject(root) as any;
    expect(afterFlushDoc.novel.chapters[0].title).toBe('第 1 章 星辉落在旧跑道');
    expect(afterFlushDoc.novel.chapters[0].summary).toBe('本轮中途附带的延迟摘要');

    // 5. Genuine external tamper of project.yaml STILL trips `native-source-project-document-drift`!
    writeFileSync(
      path.join(root, 'project.yaml'),
      `${readFileSync(path.join(root, 'project.yaml'), 'utf8')}\n# external tamper\n`,
      'utf8',
    );
    await expect(validator.validateSource()).rejects.toThrow(
      'native-source-project-document-drift',
    );
  }, 30_000);

  it('P2-4: normalizes Windows drive-letter casing in projects.db and deduplicates legacy lowercase/uppercase rows', () => {
    expect(normalizeProjectRegistryPath('c:\\Workspace\\Demo\\demo\\')).toBe(
      'C:\\Workspace\\Demo\\demo',
    );
    expect(normalizeProjectRegistryPath('c:/Workspace/Demo/demo')).toBe(
      'C:\\Workspace\\Demo\\demo',
    );
    expect(normalizeProjectRegistryPath('C:\\')).toBe('C:\\');
    expect(normalizeProjectRegistryPath('/p/alpha')).toBe('/p/alpha');

    // 1. Fresh registration with lowercase drive letter stores canonical uppercase drive letter.
    const first = ensureProject({
      name: '魔法少女东海帝皇',
      type: 'novel',
      localFingerprint: 'c:\\Workspace\\Demo\\tmp-profiles\\demo-book',
      path: 'c:\\Workspace\\Demo\\tmp-profiles\\demo-book',
    });
    expect(first.localFingerprint).toBe('C:\\Workspace\\Demo\\tmp-profiles\\demo-book');
    expect(first.path).toBe('C:\\Workspace\\Demo\\tmp-profiles\\demo-book');

    // 2. Re-querying or re-registering with opposite drive-letter case resolves to the SAME projectId (no double row).
    expect(getProject('c:\\Workspace\\Demo\\tmp-profiles\\demo-book')?.projectId).toBe(
      first.projectId,
    );
    expect(getProject('C:\\Workspace\\Demo\\tmp-profiles\\demo-book')?.projectId).toBe(
      first.projectId,
    );
    const second = ensureProject({
      projectId: first.projectId,
      name: '魔法少女东海帝皇',
      type: 'novel',
      localFingerprint: 'C:\\Workspace\\Demo\\tmp-profiles\\demo-book',
      path: 'C:\\Workspace\\Demo\\tmp-profiles\\demo-book',
    });
    expect(second.projectId).toBe(first.projectId);

    const db = getDb();
    const activeRows = db
      .prepare(
        'SELECT project_id, local_fingerprint FROM projects WHERE deleted_at IS NULL AND lower(local_fingerprint) = lower(?)',
      )
      .all('C:\\Workspace\\Demo\\tmp-profiles\\demo-book') as Array<{
      project_id: string;
      local_fingerprint: string;
    }>;
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0]?.local_fingerprint).toBe('C:\\Workspace\\Demo\\tmp-profiles\\demo-book');

    // 3. Pre-existing legacy duplicate rows (`c:\...` 00098 + `C:\...` 00099) are deduplicated in listProjects()
    //    and reconciled cleanly on ensureProject().
    db.prepare(
      `INSERT INTO projects (project_id, project_name, project_type, local_fingerprint, project_path, created_at, updated_at)
       VALUES ('00098', 'DupBook', 'novel', 'c:\\Workspace\\Dup\\Book', 'c:\\Workspace\\Dup\\Book', '2026-11-22T01:00:00Z', '2026-11-22T01:00:00Z'),
              ('00099', 'DupBook', 'novel', 'C:\\Workspace\\Dup\\Book', 'C:\\Workspace\\Dup\\Book', '2026-11-22T02:00:00Z', '2026-11-22T02:00:00Z')`,
    ).run();

    const listedDup = listProjects().filter((r) => r.name === 'DupBook');
    expect(listedDup).toHaveLength(1);
    expect(listedDup[0]?.projectId).toBe('00099');
    expect(listedDup[0]?.localFingerprint).toBe('C:\\Workspace\\Dup\\Book');

    const reconciled = ensureProject({
      projectId: '00099',
      name: 'DupBook',
      type: 'novel',
      localFingerprint: 'c:\\Workspace\\Dup\\Book',
      path: 'c:\\Workspace\\Dup\\Book',
    });
    expect(reconciled.projectId).toBe('00099');
    const remainingDup = db
      .prepare(
        "SELECT project_id FROM projects WHERE deleted_at IS NULL AND lower(local_fingerprint) = lower('C:\\Workspace\\Dup\\Book')",
      )
      .all();
    expect(remainingDup).toHaveLength(1);

    // 4. [P1-2] Dual active legacy rows (`00098` lowercase + `00099` uppercase):
    //    opening original `00098` MUST preserve `00098` and tombstone duplicate `00099` atomically.
    db.prepare(
      `INSERT INTO projects (project_id, project_name, project_type, local_fingerprint, project_path, created_at, updated_at)
       VALUES ('00096', 'OriginalLower', 'novel', 'c:\\Workspace\\Dup2\\Book', 'c:\\Workspace\\Dup2\\Book', '2026-11-22T01:00:00Z', '2026-11-22T01:00:00Z'),
              ('00097', 'OriginalLower', 'novel', 'C:\\Workspace\\Dup2\\Book', 'C:\\Workspace\\Dup2\\Book', '2026-11-22T02:00:00Z', '2026-11-22T02:00:00Z')`,
    ).run();

    const preservedOriginal = ensureProject({
      projectId: '00096',
      name: 'OriginalLower',
      type: 'novel',
      localFingerprint: 'c:\\Workspace\\Dup2\\Book',
      path: 'c:\\Workspace\\Dup2\\Book',
    });
    expect(preservedOriginal.projectId).toBe('00096');
    expect(preservedOriginal.localFingerprint).toBe('C:\\Workspace\\Dup2\\Book');
    const activeDup2 = db
      .prepare(
        "SELECT project_id, local_fingerprint FROM projects WHERE deleted_at IS NULL AND lower(local_fingerprint) = lower('C:\\Workspace\\Dup2\\Book')",
      )
      .all() as Array<{ project_id: string; local_fingerprint: string }>;
    expect(activeDup2).toEqual([
      { project_id: '00096', local_fingerprint: 'C:\\Workspace\\Dup2\\Book' },
    ]);
    const tombstonedDup2 = db
      .prepare("SELECT deleted_at, local_fingerprint FROM projects WHERE project_id = '00097'")
      .get() as { deleted_at: string | null; local_fingerprint: string };
    expect(tombstonedDup2.deleted_at).toBeTruthy();
    expect(tombstonedDup2.local_fingerprint).toMatch(/^__archived__:00097:/);
  });

  it('P1-1 r2: firstChapterExecutionFallback rejects stale cross-turn task grants and non-chapter-tool execution grants even when episodeId is firstEpisodeId', async () => {
    const root = makeTempProject('u2b-rc-r2-guard-');
    const ep1 = 'ep-11111111-1111-4111-8111-111111111111';
    const doc = createEmptyProjectDocument('FailClosed测试');
    doc.episode_outlines = episodeOutlinesSchema.parse([{ id: ep1, index: 0, title: '第一章' }]);
    delete (doc as { novel?: unknown }).novel;
    saveProject(root, doc);
    ensureProject({
      name: doc.meta.name,
      type: 'novel',
      localFingerprint: path.resolve(root),
      path: path.resolve(root),
    });

    const model: ModelRef = { keyId: 'owned', modelId: 'bounded' };
    const specs: PiNativeToolSpec[] = [
      { id: 'write_chapter', description: 'Write chapter', parametersJson: { type: 'object' } },
      {
        id: 'setting_md_update',
        description: 'Update setting',
        parametersJson: { type: 'object' },
      },
    ];
    let callNum = 0;
    const gateway = createGatewayModels({
      gatewayDispatch: async () => {
        callNum += 1;
        if (callNum % 2 === 1) {
          return {
            model: 'bounded',
            text: 'Check guard',
            finishReason: 'tool_use',
            usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
            toolCalls: [
              {
                id: `tc-guard-${callNum}`,
                name: 'write_chapter',
                arguments: JSON.stringify({ episodeId: ep1 }),
              },
            ],
          };
        }
        return {
          model: 'bounded',
          text: 'Done',
          finishReason: 'stop',
          usage: { promptTokens: 2, completionTokens: 1, totalTokens: 3 },
        };
      },
    });
    gateway.setModelHardLimits('owned', 'bounded', {
      version: 1,
      provenance: 'u2b-rc-r2-test',
      contextWindow: 32768,
      maxOutputTokens: 4096,
    });
    const host = await openClosureDialogueHost({
      projectPath: root,
      gateway,
      runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
    });
    hosts.push(host);

    const capture = captureNativeAuthorOperation(
      { projectPath: root, permissionMode: 'discussion', tools: specs, roleToolCandidates: {} },
      { planId: 'owned' },
      () => ({ ceilingTokens: 1_000_000 }),
    );

    // Turn 1: grant non-chapter-tool execution authority (`setting_md_update` only) -> MUST reject firstChapterExecutionFallback even with episodeId = ep1!
    let nonChapterToolRead: unknown;
    let sameTurnTaskRead: unknown;
    const op1 = { projectPath: root, sessionId: 'S-r2-guard', originalRequestId: 'req-r2-1' };
    await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: op1.sessionId,
        requestId: op1.originalRequestId,
        userContent: '第一轮',
        permissionMode: 'discussion',
        modelRef: model,
        tools: specs,
        operationCapture: capture,
        runPlan: { planId: 'owned' },
        maxRounds: 2,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        const occ = occurrence(call);
        const nonChReq = await host.ports.requestNativeWorkbenchExecution!({
          projectPath: root,
          sessionId: op1.sessionId,
          id: 'req-setting-only',
          text: '仅允许更新设定',
          expectedRevision: 0,
          scope: {
            taskId: op1.originalRequestId,
            goal: '改设定',
            targets: [{ domain: 'setting', id: 'setting.md' }],
            toolIds: ['setting_md_update'],
            termination: { kind: 'task', taskId: op1.originalRequestId },
          },
        });
        await host.ports.answerNativeWorkbenchExecution!({
          projectPath: root,
          sessionId: op1.sessionId,
          id: 'ans-setting-only',
          questionId: 'req-setting-only',
          text: '允许',
          allow: true,
          scope: nonChReq.question!.proposedScope,
          expectedRevision: nonChReq.revision,
        });
        nonChapterToolRead = await host.ports.readNativeReadContext!({
          ...op1,
          source: 'ordinary',
          episodeId: ep1,
          toolOccurrence: occ,
        });

        // Now revoke and grant a valid one-shot `task` write_chapter grant bound to op1.originalRequestId.
        const wbBefore = await host.ports.readNativeWorkbench!({
          projectPath: root,
          sessionId: op1.sessionId,
        });
        const afterRevoke = await host.ports.revokeNativeWorkbenchExecution!({
          projectPath: root,
          sessionId: op1.sessionId,
          expectedRevision: wbBefore!.revision,
        });
        const chReq = await host.ports.requestNativeWorkbenchExecution!({
          projectPath: root,
          sessionId: op1.sessionId,
          id: 'req-task-ch1',
          text: '仅本轮允许写第 1 章',
          expectedRevision: afterRevoke.revision,
          scope: {
            taskId: op1.originalRequestId,
            goal: '写第 1 章',
            targets: [{ domain: 'chapter', id: ep1 }],
            toolIds: ['write_chapter'],
            termination: { kind: 'task', taskId: op1.originalRequestId },
          },
        });
        await host.ports.answerNativeWorkbenchExecution!({
          projectPath: root,
          sessionId: op1.sessionId,
          id: 'ans-task-ch1',
          questionId: 'req-task-ch1',
          text: '允许本轮',
          allow: true,
          scope: chReq.question!.proposedScope,
          expectedRevision: chReq.revision,
        });
        sameTurnTaskRead = await host.ports.readNativeReadContext!({
          ...op1,
          source: 'ordinary',
          episodeId: ep1,
          toolOccurrence: occ,
        });
        return { output: 'ok' };
      },
    );

    // Turn 2 on SAME session WITHOUT revoking turn 1's one-shot task grant: MUST fail closed!
    let staleCrossTurnRead: unknown;
    const op2 = { projectPath: root, sessionId: 'S-r2-guard', originalRequestId: 'req-r2-2' };
    await host.ports.runNativeTurn(
      {
        projectPath: root,
        sessionId: op2.sessionId,
        requestId: op2.originalRequestId,
        userContent: '第二轮新请求',
        permissionMode: 'discussion',
        modelRef: model,
        tools: specs,
        operationCapture: capture,
        runPlan: { planId: 'owned' },
        maxRounds: 2,
        abort: new AbortController().signal,
        onEvent: () => undefined,
      },
      async (call) => {
        staleCrossTurnRead = await host.ports.readNativeReadContext!({
          ...op2,
          source: 'ordinary',
          episodeId: ep1,
          toolOccurrence: occurrence(call),
        });
        return { output: 'ok' };
      },
    );

    expect(nonChapterToolRead).toMatchObject({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });
    expect(sameTurnTaskRead).toMatchObject({
      status: 'qualified',
      context: { target: { episodeId: ep1, targetOrdinal: 0 } },
    });
    expect(staleCrossTurnRead).toMatchObject({
      status: 'unavailable',
      reason: 'ancestor-unavailable',
    });
  }, 30_000);

  it('P1-4 r2: deferred sync-chapters-meta re-defers when a second leader run becomes active while awaiting lock, and restoreOwner clears pre-restore pending snapshots', async () => {
    const root = makeTempProject('u2b-defer-race-');
    const doc = createEmptyProjectDocument('延迟Flush竞态测试');
    doc.novel = {
      chapters: [
        {
          id: '第01章',
          title: '初始标题',
          sort_order: 0,
          status: 'draft',
          summary: '初始摘要',
          sections: [],
        },
      ],
      story_decisions: [],
    };
    saveProject(root, doc);

    ipcHandlers.clear();
    registerProjectMetaIpc();
    const syncHandler = ipcHandlers.get('project:sync-chapters-meta')!;
    let active = true;
    setProjectMetaLeaderRunChecker(() => active);

    // 1. Schedule a deferred sync during run #1.
    await syncHandler(mainFrameEvent, root, [
      {
        id: '第01章',
        title: '初始标题',
        sort_order: 0,
        status: 'draft',
        summary: '轮次1延迟摘要',
        sections: [],
      },
    ]);
    expect((loadProject(root) as any).novel.chapters[0].summary).toBe('初始摘要');

    // 2. Hold the project lock while flush starts after run #1 ends, then start run #2 BEFORE lock releases.
    let releaseLock!: () => void;
    let enteredLock!: () => void;
    const lockEntered = new Promise<void>((resolve) => {
      enteredLock = resolve;
    });
    const lockHeld = withProjectLock(root, async () => {
      enteredLock();
      await new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
    });
    await lockEntered;

    active = false;
    const flushPromise = flushDeferredChaptersMetaSync(root);
    // Flush has dequeued and is now waiting on withProjectLock. Now run #2 starts!
    active = true;
    releaseLock();
    await lockHeld;
    await flushPromise;

    // Because run #2 became active before flush acquired the lock, project.yaml MUST NOT be written mid-run!
    expect((loadProject(root) as any).novel.chapters[0].summary).toBe('初始摘要');

    // Once run #2 ends, a subsequent flush persists the re-deferred snapshot cleanly.
    active = false;
    await flushDeferredChaptersMetaSync(root);
    expect((loadProject(root) as any).novel.chapters[0].summary).toBe('轮次1延迟摘要');

    // 3. Test real `sealAgentRunsForRestore` clearing pre-restore deferred snapshots!
    setProjectMetaLeaderRunChecker(isProjectLeaderRunActive);
    const run1 = acquireProjectRun(root, 'sess-pre-restore');
    expect(run1.ok).toBe(true);
    await syncHandler(mainFrameEvent, root, [
      {
        id: '第01章',
        title: '初始标题',
        sort_order: 0,
        status: 'draft',
        summary: '恢复前过期快照',
        sections: [],
      },
    ]);

    const owner = createNativeRestoreWriteOwner(
      { projectPath: root, targetOid: 'b'.repeat(40), actionId: 'u2b-restore-clear' },
      { projectPath: root, assertCurrent() {} },
      { namespace: 'project', workId: 'W', registryId: '00001' },
    );
    sealAgentRunsForRestore(owner);
    for (const kind of [
      'project',
      'native',
      'materials',
      'backup',
      'watchers',
      'transcripts',
    ] as const) {
      owner.attach(kind, { assertSealed() {}, async drain() {}, release() {} });
    }
    if (run1.ok) run1.release();
    await owner.drain();
    // Simulate restore rolling project.yaml back to restored state.
    const restoredDoc = loadProject(root) as any;
    restoredDoc.novel.chapters[0].summary = '恢复后的真实摘要';
    saveProject(root, restoredDoc);
    await owner.release();

    // Even after a subsequent leader run finishes and triggers flush, the pre-restore snapshot MUST be gone!
    const run2 = acquireProjectRun(root, 'sess-post-restore');
    expect(run2.ok).toBe(true);
    if (run2.ok) run2.release();
    await flushDeferredChaptersMetaSync(root);
    expect((loadProject(root) as any).novel.chapters[0].summary).toBe('恢复后的真实摘要');

    // Direct helper sanity check
    clearDeferredChaptersMetaSync(root);
  });

  it('P2-6 & P2-7: extractChapterH1Title and chapter parsing do not cross lines on bare `#` and preserve trailing `#` in `# C#`', () => {
    expect(extractChapterH1Title('#\n正文第一行')).toBeUndefined();
    expect(extractChapterH1Title('#   \n正文第一行')).toBeUndefined();
    expect(extractChapterH1Title('# C#')).toBe('C#');
    expect(extractChapterH1Title('# C# ###  ')).toBe('C#');
    expect(extractChapterH1Title('---\norder: 1\n---\n\n# 第 1 章 序幕 ###\n正文')).toBe(
      '第 1 章 序幕',
    );
  });
});
