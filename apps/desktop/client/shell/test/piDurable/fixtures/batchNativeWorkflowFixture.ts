import { vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import {
  novelSchema,
  projectDocumentSchema,
  writingRulesConfigSchema,
} from '@closure/shared-contracts';
import { createEmptyProjectDocument } from '../../../main/sync';
import { ensureProject } from '@closure/storage-engine/db/projectRepository';
import { closeDb as closeShellDb } from '@closure/storage-engine/db';
import type {
  GenerationMessage,
  ModelRef,
  NativeDialoguePorts,
  PiNativeChapterSourceReadReceipt,
  ResumeChapterChainInput,
  RunChapterChainSummary,
  TextGenerationResponse,
} from '@closure/shared-contracts';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import type { SessionMessage, ToolCall } from '../../../../../agent/src/types';
const ipc = vi.hoisted(() => ({
  runtime: undefined as WorkflowRuntime | undefined,
  ports: {} as NativeDialoguePorts,
  held: false,
  handlers: new Map<
    string,
    (_event: unknown, input: ResumeChapterChainInput) => Promise<RunChapterChainSummary>
  >(),
}));
vi.mock('../../../main/runtime/piDurable/dialogueHostRegistry', async (original) => ({
  ...(await original<typeof import('../../../main/runtime/piDurable/dialogueHostRegistry')>()),
  nativeDialoguePorts: new Proxy(
    {},
    { get: (_t, key) => ipc.ports[key as keyof NativeDialoguePorts] },
  ),
}));
vi.mock('electron', () => ({
  app: { getPath: () => process.env.APPDATA!, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (
      channel: string,
      handler: (_event: unknown, input: ResumeChapterChainInput) => Promise<RunChapterChainSummary>,
    ) => ipc.handlers.set(channel, handler),
  },
}));
vi.mock('../../../main/ipc/agentIpc/runLeaseRegistry', () => ({
  getAgentRuntime: () => {
    if (!ipc.runtime) throw new Error('owned batch runtime unavailable');
    return ipc.runtime;
  },
  acquireProjectRun: () => {
    if (ipc.held) throw new Error('concurrent owned chapter control');
    ipc.held = true;
    return {
      ok: true,
      release: () => {
        ipc.held = false;
      },
    };
  },
  CHAIN_RUN_LEASE_ID: 'owned-native-batch-control',
  registerStreamAbortController: () => {},
  unregisterStreamAbortController: () => {},
  setChainRunStubSession: () => {},
}));
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (original) => {
  const actual =
    await original<typeof import('@closure/pi-runtime-host/runtime/modelGateway/modelResolution')>();
  return {
    ...actual,
    resolveModel: (ref?: ModelRef) => ({
      ...(ref ?? { keyId: 'native-batch-fixture', modelId: 'bounded-batch' }),
      protocol: 'openai-compatible' as const,
      baseUrl: 'https://owned-native-batch.invalid/v1',
      apiKey: 'synthetic-only',
      capability: 'text' as const,
    }),
  };
});
vi.mock('../../../main/ipc/modelGatewayIpc', async (original) => {
  const actual = await original<typeof import('../../../main/ipc/modelGatewayIpc')>();
  return {
    ...actual,
    resolveModel: (ref?: ModelRef) => ({
      ...(ref ?? { keyId: 'native-batch-fixture', modelId: 'bounded-batch' }),
      protocol: 'openai-compatible' as const,
      baseUrl: 'https://owned-native-batch.invalid/v1',
      apiKey: 'synthetic-only',
      capability: 'text' as const,
    }),
    resolveSummaryModel: () => undefined,
    resolveEmbeddingModel: () => {
      throw new Error('embedding transport not offered');
    },
    handleGenerateText: () => {
      throw new Error('provider forbidden');
    },
    handleGenerateTextStream: () => {
      throw new Error('provider forbidden');
    },
  };
});
vi.mock('@closure/shell-core/config/modelConfigReaders', async () => {
  const { createSyntheticTextModelConfig } = await import('../preWriteReadyFixture');
  return {
    readModelConfigFromDisk: () =>
      createSyntheticTextModelConfig('native-batch-fixture', 'bounded-batch'),
  };
});
vi.mock('@closure/shell-core/config/configPathsAndSecrets', async () => ({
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
vi.mock('../../../../../agent/src/skill/discovery', () => ({ discoverSkills: async () => [] }));
import {
  createWorkflowRuntime,
  installGatewayServices,
  registerBuiltinTools,
  RunStateStore,
  setTaskSlotResolver,
  SHELL_EFFECT_EVIDENCE_ADAPTER,
} from '@closure/desktop-agent';
import { __clearGatewayServicesForTest } from '../../../../../agent/src/gateway/seam';
import { _setAuthorProfilePathForTest } from '../../../../../agent/src/runtime/workflow';
import { setExecuteToolFn } from '../../../../../agent/src/tool/remote';
import { loadBatchRuns } from '../../../../../agent/src/tool/batch-state';
import { openClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import { currentNativePreparationContext } from '@closure/pi-runtime-host/runtime/piDurable/nativePreparationWitness';
import { captureNativeAuthorOperation } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import { captureNativeOrdinarySource } from '../../../main/runtime/piDurable/nativeOrdinarySource';
import {
  resolveProjectWorkIdentity,
  sourceLifecycleReadPort,
} from '../../../main/fs/sourceObserver';
import {
  createNativeChapterSourceValidator,
  readNativeChapterProjectDocument,
} from '../../../main/runtime/nativeChapterSourceReceipt';
import { handleToolExecute } from '../../../main/ipc/toolExecution';
import { registerClosureChainIpc } from '../../../main/ipc/closureChainIpc';
import { closeDialogueHostsForProject } from '../../../main/runtime/piDurable/dialogueHostRegistry';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import {
  PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
  withPreWriteReadyProtagonist,
} from '../preWriteReadyFixture';

export interface BatchAction {
  content: string;
  toolCalls?: { name: string; args: Record<string, unknown> }[];
}
export interface BatchScenario {
  leader: BatchAction[];
  routeDecisions: string[];
  severities: ('warn' | undefined)[];
  adjudication: 'accept' | 'parse-fail';
}
export const BATCH_BODY = '黄昏的荒野上，主角攥紧行囊走向城墙。BATCH_NATIVE_ORIGINAL_BODY';
export const chapterCall = (episodeId: string, chapterId: string, goal: string) => ({
  name: 'write_chapter',
  args: { episodeId, chapterId, chapterBrief: { goal } },
});

export function writeBatchNativeProject(projectPath: string) {
  mkdirSync(join(projectPath, 'chapters'), { recursive: true });
  mkdirSync(join(projectPath, 'settings'), { recursive: true });
  const resolved = resolve(projectPath);
  const { projectId } = ensureProject({
    name: 'Owned native batch',
    type: 'novel',
    localFingerprint: resolved,
    path: resolved,
  });
  const base = createEmptyProjectDocument('Owned native batch');
  base.meta.project_id = projectId;
  const project = projectDocumentSchema.parse({
    ...base,
    creative_brief: {
      rawRequirement: '荒野突围主线，主角护送火种抵达主城锚点',
      genre: '奇幻',
      tone: '冷峻写实',
      commitments: [{ type: 'HE', content: '圆满' }],
      creative_philosophy: PRE_WRITE_READY_CREATIVE_PHILOSOPHY,
    },
    asset_cards: [
      withPreWriteReadyProtagonist({
        id: 'char-hero',
        type: 'character',
        name: '主角',
        tier: 'core',
        summary: '背负火种的荒野斥候',
      }),
    ],
    outline_v2: {
      central_conflict: '荒野势力围城与主角突围',
      main_goal: '护送火种抵达主城锚点',
      phases: [{ id: 'phase-1', title: '第一卷', goal: '突破城郊封锁线并完成锚点收束' }],
    },
    scene_graph: {
      nodes: [
        {
          id: 'sc1',
          lineTags: ['main'],
          episodeId: 'ep0',
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 0 },
        },
        {
          id: 'sc2',
          lineTags: ['main'],
          episodeId: 'ep0',
          storyTime: 2,
          presentationOrder: { chapter: 0, pos: 1 },
          outcomeType: '冲突爆发',
        },
        {
          id: 'sc3',
          lineTags: ['main'],
          episodeId: 'ep1',
          storyTime: 3,
          presentationOrder: { chapter: 1, pos: 0 },
        },
        {
          id: 'sc4',
          lineTags: ['main'],
          episodeId: 'ep1',
          storyTime: 4,
          presentationOrder: { chapter: 1, pos: 1 },
          role: 'core-anchor',
        },
      ],
      edges: [
        { id: 'e1', from: 'sc1', to: 'sc2', type: 'CAUSAL' },
        { id: 'e2', from: 'sc2', to: 'sc3', type: 'CAUSAL' },
        { id: 'e3', from: 'sc3', to: 'sc4', type: 'CAUSAL' },
      ],
      lines: [{ id: 'main', name: '主线' }],
      version: 0,
      updatedBy: 'user',
    },
    episode_outlines: [
      {
        id: 'ep0',
        index: 0,
        title: '第2章',
        phase_ref: 'phase-1',
        core_event: '主角在黄昏荒野突破城郊封锁线，抢先占据外墙缺口。',
      },
      {
        id: 'ep1',
        index: 1,
        title: '第3章',
        phase_ref: 'phase-1',
        core_event: '主角沿着外墙逼近主城锚点并完成关键收束。',
      },
    ],
    novel: {
      chapters: [0, 1].map((index) => ({
        id: `ch-${index}`,
        title: `c${index}`,
        sort_order: index,
        episodeRefs: [`ep${index}`],
        sections: [
          { id: `section-${index}`, sort_order: 0, content_file: `chapters/ch-${index}.md` },
        ],
      })),
    },
  });
  writeFileSync(join(projectPath, 'project.yaml'), JSON.stringify(project));
  writeFileSync(
    join(projectPath, 'settings', 'writing-rules.json'),
    JSON.stringify(writingRulesConfigSchema.parse({ styleConfirmed: true })),
  );
  writeFileSync(
    join(projectPath, 'settings', 'style.md'),
    '冷峻写实，长短句交替，聚焦荒野突围张力。\n',
  );
  // Both registered targets have empty frontmatter-only chapter files before any prose lands.
  writeFileSync(join(projectPath, 'chapters', 'ch-0.md'), '---\norder: 2\ntitle: c0\n---\n');
  writeFileSync(join(projectPath, 'chapters', 'ch-1.md'), '---\norder: 3\ntitle: c1\n---\n');
}

function textContent(content: GenerationMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .map((part) => {
      if (part.type !== 'text') throw new Error('native batch fixture accepts text only');
      return part.text;
    })
    .join('\n');
}
function checkpointSummary(value: unknown): { runId: string; status: string } {
  if (
    !value ||
    typeof value !== 'object' ||
    !('runId' in value) ||
    typeof value.runId !== 'string' ||
    !('status' in value) ||
    typeof value.status !== 'string'
  )
    throw new Error('actual native checkpoint summary missing');
  return { runId: value.runId, status: value.status };
}
export function batchModelScript(scenario: BatchScenario) {
  let leaderIndex = 0,
    routeIndex = 0,
    reviewIndex = 0;
  let activeChapterId: string | undefined;
  const requestedChapterReads = new Set<string>();
  const notes: string[] = [],
    phases: string[] = [];
  const generate = (messages: readonly GenerationMessage[]) => {
    const system = messages
      .filter((message) => message.role === 'system')
      .map((message) => textContent(message.content))
      .join('\n');
    const content = messages
      .filter((message) => message.role !== 'system')
      .map((message) => textContent(message.content));
    let text: string, calls: ToolCall[] | undefined;
    if (content.some((value) => value.includes('<session_state readonly="true">'))) {
      if (content.at(-1)?.includes('[链完成事件 · 系统回注]'))
        return { text: '已按作者明确裁决完成旧章，等待下一条作者指令。' };
      const note = content
        .filter((value) => value.includes('<session_state readonly="true">'))
        .at(-1)!;
      notes.push(note);
      const action = scenario.leader[leaderIndex++];
      if (!action) throw new Error('native batch leader script exhausted');
      text = action.content;
      for (const call of action.toolCalls ?? [])
        if (call.name === 'write_chapter') {
          if (typeof call.args.chapterId !== 'string')
            throw new Error('owned chapter target missing');
          activeChapterId = call.args.chapterId;
        }
      calls = action.toolCalls?.map((call, index) => ({
        id: `native-batch-call-${leaderIndex}-${index}`,
        name: call.name,
        arguments: JSON.stringify(call.args),
      }));
    } else if (system.includes('出发核查员')) {
      phases.push('writer-check');
      text =
        JSON.stringify({
          checklist: {
            entities_checked: true,
            sources_grounded: true,
            gaps_cleared: true,
            contradictions_zero: true,
          },
          pass: true,
          gaps: [],
          suggestions: [],
          archive_issues: [],
        }) + '\n<VERIFICATION_VERDICT_READY>';
    } else if (system.includes('故事写作者')) {
      const prompt =
        messages
          .filter((message) => message.role === 'user')
          .map((message) => textContent(message.content))
          .at(-1) ?? '';
      if (prompt.includes('<CAST_DECLARATION_READY>')) {
        phases.push('cast');
        text =
          JSON.stringify({
            synopsis: '主角走向城墙。',
            present: [{ name: '主角' }],
            mentioned: [],
          }) + '\n<CAST_DECLARATION_READY>';
      } else if (prompt.includes('<RESEARCH_BRIEF_READY>')) {
        if (!activeChapterId) throw new Error('owned research chapter target missing');
        if (activeChapterId === 'ch-0' && !requestedChapterReads.has(activeChapterId)) {
          requestedChapterReads.add(activeChapterId);
          phases.push('writer-source-read');
          text = '先读取本章已有原文。';
          calls = [
            {
              id: `native-batch-source-read-${activeChapterId}`,
              name: 'read_chapters',
              arguments: JSON.stringify({ mode: 'full_text', chapterId: activeChapterId }),
            },
          ];
        } else {
          phases.push('writer-plan');
          text =
            JSON.stringify({
              plan: '按任务卡前进',
              entries: [],
              issues: [],
              execution_plan: [{ scene_ref: 'sc1', beat_coverage: '前进' }],
              deviations: [],
            }) + '\n<RESEARCH_BRIEF_READY>';
        }
      } else {
        phases.push('draft');
        text =
          JSON.stringify({ title: '批量原稿', text: BATCH_BODY, wordCount: 2800 }) +
          '\n<DRAFT_READY>';
      }
    } else if (system.includes('规划审核'))
      text = JSON.stringify({ verdict: 'pass', summary: '卡可写', findings: [] });
    else if (system.includes('路由判决')) {
      phases.push('route');
      text = JSON.stringify({
        decision: scenario.routeDecisions[routeIndex++],
        reason: 'Owned scripted route',
      });
    } else if (system.includes('完整性审核') || system.includes('仅查跨章/跨弧'))
      text = JSON.stringify({ findings: [], summary: '无缺漏', degraded: false });
    else if (system.includes('状态提取'))
      text = JSON.stringify({ storyTime: 5, title: '无额外状态变化', subjects: [], patches: [] });
    else if (system.includes('灰区创作裁决器')) {
      phases.push('adjudicator');
      text =
        scenario.adjudication === 'parse-fail'
          ? '无法给出结构化建议，请作者裁决。'
          : JSON.stringify({
              analysis: '角色语气灰区',
              recommendation: 'accept',
              recommendationReason: '未违硬约束',
              options: [
                { label: '接受为真相', reason: '保留作者声音' },
                { label: '改稿', reason: '可另行修订' },
              ],
            });
    } else if (system.includes('你是导演'))
      text = JSON.stringify({ infoRelease: [], emotion: { points: [] }, atomicEdits: null });
    else if (system.includes('资料员')) text = '本次无额外召回。';
    else if (
      system.includes('Reader-Audit 双层 L2') ||
      system.includes('独立读者视角审校编辑') ||
      system.includes('多维度')
    ) {
      const isArbitration =
        messages.some((m) => m.role === 'assistant') ||
        content.some((c) => c.includes('外层链内联合会诊与取证已返回'));
      const severity = isArbitration
        ? scenario.severities[Math.max(0, reviewIndex - 1)]
        : scenario.severities[reviewIndex++];
      text = JSON.stringify({
        verdict: severity ? 'revise' : 'accept',
        summary: severity ? '灰区待裁决' : '达标',
        dimensions: severity
          ? [
              {
                name: 'consistency',
                findings: [
                  {
                    subClass: 'Characterization.ooc',
                    severity,
                    quote: '主角攥紧行囊走向城墙',
                    location: '句12',
                    explanation: '角色转折灰区',
                  },
                ],
              },
            ]
          : [],
        reasons: [],
      });
    } else
      text = JSON.stringify({
        title: '批量原稿',
        text: BATCH_BODY,
        wordCount: 2800,
        patches: [],
        actions: [],
        beats: [],
      });
    return { text, ...(calls ? { toolCalls: calls } : {}) };
  };
  return { generate, notes, phases, leaderCalls: () => leaderIndex };
}

/** Real main-host authority, original capture, SQLite checkpoint and claims.
 * Only model responses are scripted; no finite Agent host or fabricated receipts. */
export async function openBatchNativeWorkflow(
  projectPath: string,
  script: ReturnType<typeof batchModelScript>,
) {
  allowPath(projectPath);
  registerBuiltinTools();
  installGatewayServices({
    gatewayMode: 'compat',
    durableMode: 'off',
    applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
  });
  const ref = { keyId: 'native-batch-fixture', modelId: 'bounded-batch' };
  _setAuthorProfilePathForTest(join(projectPath, '.closure', 'owned-author.md'));
  setTaskSlotResolver(() => ref);
  const remoteCalls: string[] = [];
  setExecuteToolFn(async (toolId, params, context) => {
    if (context.projectDir !== projectPath) throw new Error('foreign batch tool project');
    if (toolId.startsWith('git_'))
      throw new Error('Git execution forbidden in owned batch fixture');
    remoteCalls.push(toolId);
    return handleToolExecute({ toolId, params: params as Record<string, unknown>, ...context });
  });
  let physicalCalls = 0;
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      await currentNativePreparationContext()?.assertCurrent();
      if (++physicalCalls > 160) throw new Error('owned batch model bound exceeded');
      const result = script.generate(call.payload.request.messages);
      return {
        model: ref.modelId,
        ...result,
        finishReason: result.toolCalls ? 'tool_use' : 'stop',
        usage: { promptTokens: 4, completionTokens: 6, totalTokens: 10 },
      } satisfies TextGenerationResponse;
    },
  });
  gateway.setModelHardLimits(ref.keyId, ref.modelId, {
    version: 1,
    provenance: 'owned-native-batch-script',
    contextWindow: 65536,
    maxOutputTokens: 4096,
  });
  const workIdentity = resolveProjectWorkIdentity(projectPath);
  if (!workIdentity.ok)
    throw new Error(`batch fixture work identity unavailable: ${workIdentity.errorKind}`);
  const host = await openClosureDialogueHost({
    projectPath,
    gateway,
    workbenchSources: sourceLifecycleReadPort,
    resolveWorkbenchIdentity: () => workIdentity.identity,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 1_000_000 }) },
  });
  const checkpoints: { operation: unknown; runId: string; status: string }[] = [],
    consumes: string[] = [],
    reads: { runId?: string; status?: string; author: boolean }[] = [];
  const children: {
    role: string;
    tools: string[];
    toolErrorPolicy?: string;
    status: string;
    error?: string;
  }[] = [];
  const sourceReads: PiNativeChapterSourceReadReceipt[] = [];
  const sourceTrace: unknown[] = [],
    sourceTraceKeys = new Set<string>();
  let traceBytes = 0,
    traceTruncated = false;
  const trace = (value: unknown) => {
    const encoded = JSON.stringify(value);
    if (sourceTraceKeys.has(encoded)) return;
    if (sourceTrace.length >= 96 || traceBytes + Buffer.byteLength(encoded) > 384 * 1024) {
      traceTruncated = true;
      return;
    }
    sourceTraceKeys.add(encoded);
    traceBytes += Buffer.byteLength(encoded);
    sourceTrace.push(value);
  };
  const ports: NativeDialoguePorts = {
    ...host.ports,
    captureNativeAuthorOperation: (input) => {
      const token = captureNativeAuthorOperation(input, { planId: 'owned-native-batch' }, () => ({
        ceilingTokens: 1_000_000,
      }));
      if (token) captureNativeOrdinarySource(token, input.projectPath);
      return token;
    },
    createNativeChapterSourceValidator: (input) => {
      trace({
        kind: 'validator-input',
        basisPriorChapters: input.basis?.priorChapters,
        operation: input.operation,
      });
      return createNativeChapterSourceValidator({
        ...input,
        readOriginalSourceRevisions: async (request) => {
          const revisions = await host.ports.readNativeOperationSourceRevisions!(request);
          trace({ kind: 'original-revisions', operation: request.operation, revisions });
          return revisions;
        },
        readReceipts: async (request) => {
          try {
            const receipts = await host.ports.readNativeOperationSourceReceipts!(request);
            for (const receipt of receipts)
              if (
                receipt.kind === 'native-chapter-source-read' &&
                !sourceReads.some((read) => read.occurrenceKey === receipt.occurrenceKey)
              )
                sourceReads.push(receipt);
            trace({ kind: 'receipts', ...request, receipts });
            return receipts;
          } catch (error) {
            trace({
              kind: 'receipts-refused',
              operation: request.operation,
              error: error instanceof Error ? error.message : String(error),
            });
            throw error;
          }
        },
      });
    },
    readNativeChapterCheckpoint: async (input) => {
      const result = await host.ports.readNativeChapterCheckpoint!(input);
      reads.push({
        ...(result ? checkpointSummary(result.snapshot) : {}),
        author: input.author !== undefined,
      });
      return result;
    },
    persistNativeChapterCheckpoint: async (input) => {
      const result = await host.ports.persistNativeChapterCheckpoint!(input);
      checkpoints.push({ operation: input.operation, ...checkpointSummary(input.snapshot) });
      return result;
    },
    consumeNativeChapterCheckpoint: async (input) => {
      const result = await host.ports.consumeNativeChapterCheckpoint!(input);
      consumes.push(input.checkpoint.runId);
      return result;
    },
    runNativeChild: async (input, execute) => {
      const result = await host.ports.runNativeChild(input, execute);
      children.push({
        role: input.role,
        tools: input.tools.map((tool) => tool.id),
        toolErrorPolicy: input.toolErrorPolicy,
        status: result.status,
        ...(result.status === 'error' ? { error: result.error } : {}),
      });
      return result;
    },
  };
  ipc.ports = ports;
  const runtime = createWorkflowRuntime({
    nativeDialogue: ports,
    runState: new RunStateStore(),
    generate: async () => {
      throw new Error('second model executor forbidden');
    },
  });
  ipc.runtime = runtime;
  registerClosureChainIpc();
  const inspectAcceptance = (stage: string) => {
    const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
      readonly: true,
    });
    try {
      const occurrences = db
        .prepare(
          "SELECT occurrence_key,status,result_json,evidence_json FROM closure_pi_occurrences WHERE tool_id='accept_chapter_candidate' LIMIT 8",
        )
        .all();
      const current = db.prepare('SELECT * FROM closure_pi_chapter_current LIMIT 4').all();
      const bindings = (
        db
          .prepare(
            'SELECT conversation_id,request_id,binding_json FROM closure_pi_bindings LIMIT 64',
          )
          .all() as { conversation_id: string; request_id: string; binding_json: string }[]
      ).flatMap((row) => {
        const binding = JSON.parse(row.binding_json);
        const revisions = binding.authority?.revisions ?? {};
        if (!revisions.native_chapter_source_basis) return [];
        return [
          {
            conversationId: row.conversation_id,
            requestId: row.request_id,
            actor: binding.authority.actor,
            sourceBasis: JSON.parse(revisions.native_chapter_source_basis),
            sourceBasisHash: revisions.native_chapter_source_basis_sha256,
            chapterExecution: revisions['closure.chapter-execution']
              ? JSON.parse(revisions['closure.chapter-execution'])
              : undefined,
          },
        ];
      });
      const project = readNativeChapterProjectDocument(projectPath);
      const parsedNovel = novelSchema.safeParse(project.novel);
      trace({
        kind: 'acceptance-state',
        stage,
        current,
        occurrences,
        bindings,
        novel: project.novel,
        episodeOutlines: project.episode_outlines,
        novelValid: parsedNovel.success,
        ...(parsedNovel.success
          ? {
              chapterFiles: parsedNovel.data.chapters.map((chapter) => ({
                id: chapter.id,
                files: chapter.sections.map((section) => ({
                  path: section.content_file,
                  exists: existsSync(join(projectPath, section.content_file)),
                })),
              })),
            }
          : { novelIssues: parsedNovel.error.issues }),
        batches: loadBatchRuns(projectPath),
      });
    } finally {
      db.close();
    }
  };
  const diagnostic = () => ({
    physicalCalls,
    children,
    checkpoints,
    consumes,
    reads,
    phases: script.phases,
    sourceTrace,
    traceTruncated,
    secondModelExecutorAllowed: false,
    installedProviderOrAccountUsed: false,
  });
  return {
    runtime,
    host,
    checkpoints,
    consumes,
    reads,
    sourceReads,
    remoteCalls,
    diagnostic,
    physicalCalls: () => physicalCalls,
    async turn(sessionId: string, content: string): Promise<SessionMessage[]> {
      const session = runtime.getSession(sessionId)!;
      const before = session.messages.length;
      const answeredQuestions = new Set<string>();
      const tryAnswerReadContext = () => {
        for (const question of runtime.listPendingQuestions(sessionId)) {
          if (answeredQuestions.has(question.questionId)) continue;
          if (question.questionId.startsWith('workbench-execution:')) {
            answeredQuestions.add(question.questionId);
            const rawQuestionId = question.questionId.slice('workbench-execution:'.length);
            void (async () => {
              const authority = await host.ports.readNativeWorkbench!({ projectPath, sessionId });
              if (!authority?.question?.proposedScope) return;
              await host.ports.answerNativeWorkbenchExecution!({
                projectPath,
                sessionId,
                id: `batch-wb-answer-${rawQuestionId}`,
                questionId: rawQuestionId,
                allow: true,
                text: '允许执行批量章节写入与接收。',
                scope: authority.question.proposedScope,
                expectedRevision: authority.revision,
              });
              await runtime.refreshWorkbenchAuthority(sessionId);
              runtime.resolveQuestion(sessionId, question.questionId, {
                kind: 'candidate',
                index: 0,
                text: '允许执行批量章节写入与接收。',
              });
            })();
            continue;
          }
          if (question.questionId.startsWith('chapter-content:')) {
            answeredQuestions.add(question.questionId);
            runtime.resolveQuestion(sessionId, question.questionId, {
              kind: 'candidate',
              index: 1,
              text: question.candidates?.[1]?.headline ?? '保留草稿，结束本轮',
            });
            continue;
          }
          if (!question.readContextQuestion) continue;
          answeredQuestions.add(question.questionId);
          const answer = {
            kind: 'candidate' as const,
            index: 0,
            text: question.candidates![0].headline,
          };
          void host.ports.answerNativeReadContextQuestion!({
            projectPath,
            sessionId,
            ref: question.readContextQuestion,
            answer,
          }).then(() => {
            runtime.resolveQuestion(sessionId, question.questionId, answer);
          });
        }
      };
      const poll = setInterval(tryAnswerReadContext, 25);
      try {
        await runtime.streamMessage({
          sessionId,
          content,
          runPlan: { planId: 'owned-native-batch' },
          abortSignal: new AbortController().signal,
          sendEvent: () => {
            tryAnswerReadContext();
          },
        });
      } finally {
        clearInterval(poll);
      }
      inspectAcceptance('after-turn');
      return session.messages.slice(before);
    },
    async accept(sessionId: string, chapterId: string, expectedRunId: string) {
      const handle = ipc.handlers.get('closure:resume-chapter-chain');
      if (!handle) throw new Error('actual chapter control unavailable');
      const mainFrame = {};
      const mainFrameEvent = {
        sender: { id: 1, mainFrame, isDestroyed: () => false },
        senderFrame: mainFrame,
      };
      inspectAcceptance('before');
      try {
        return await handle(mainFrameEvent, {
          projectPath,
          sessionId,
          chapterId,
          expectedRunId,
          action: 'accept',
        });
      } finally {
        inspectAcceptance('after');
      }
    },
    async abort(sessionId: string, chapterId: string) {
      const handle = ipc.handlers.get('closure:resume-chapter-chain');
      if (!handle) throw new Error('actual chapter control unavailable');
      const mainFrame = {};
      const mainFrameEvent = {
        sender: { id: 1, mainFrame, isDestroyed: () => false },
        senderFrame: mainFrame,
      };
      return await handle(mainFrameEvent, {
        projectPath,
        sessionId,
        chapterId,
        action: 'abort',
      });
    },
    rows() {
      const db = new Database(join(projectPath, '.closure/runtime/pi-durable.sqlite'), {
        readonly: true,
      });
      try {
        return {
          checkpoints: db
            .prepare('SELECT * FROM closure_pi_chapter_checkpoints ORDER BY revision')
            .all(),
          current: db.prepare('SELECT * FROM closure_pi_chapter_current').all(),
          bindings: db.prepare('SELECT * FROM closure_pi_bindings').all(),
          attempts: db.prepare('SELECT * FROM closure_pi_attempts ORDER BY rowid').all(),
        };
      } finally {
        db.close();
      }
    },
    chapter(chapterId: string) {
      return readFileSync(join(projectPath, 'chapters', `${chapterId}.md`), 'utf8');
    },
    hasChapter(chapterId: string) {
      return existsSync(join(projectPath, 'chapters', `${chapterId}.md`));
    },
    async close() {
      const evidence = process.env.NATIVE_BATCH_PAUSED_EVIDENCE;
      if (evidence)
        writeFileSync(
          join(evidence, `${basename(projectPath)}.json`),
          JSON.stringify(diagnostic(), null, 2),
          { flag: 'wx' },
        );
      await closeDialogueHostsForProject(projectPath);
      await host.close();
      closeShellDb();
      setExecuteToolFn(undefined);
      setTaskSlotResolver(undefined);
      __clearGatewayServicesForTest();
      _setAuthorProfilePathForTest(null);
      ipc.runtime = undefined;
      ipc.ports = {} as NativeDialoguePorts;
      ipc.handlers.clear();
      if (ipc.held) throw new Error('owned chapter control lease leaked');
    },
  };
}
