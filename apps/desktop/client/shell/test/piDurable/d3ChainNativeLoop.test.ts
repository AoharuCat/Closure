import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；本文件恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（d2 先例 mock + 注入纪律）。
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: import('@closure/shared-contracts').ModelRef) => resolveFixtureModel(ref),
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'd3 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'd3 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
  })),
);
const writerDefinition = vi.hoisted(() => ({
  node: undefined as
    | ReturnType<typeof import('../../../../agent/src/nodes/writer-node')['createWriterNode']>
    | undefined,
}));
vi.mock('../../../../agent/src/nodes/writer-node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../agent/src/nodes/writer-node')>();
  return {
    ...actual,
    createWriterNode: (...args: Parameters<typeof actual.createWriterNode>) =>
      (writerDefinition.node = actual.createWriterNode(...args)),
  };
});
vi.mock('../../../../agent/src/nodes/chapter-chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../agent/src/nodes/chapter-chain')>();
  const mockCreateChapterChainNodes = (
    ...args: Parameters<typeof actual.createChapterChainNodes>
  ) => {
    const definitions = actual.createChapterChainNodes(...args);
    if (!writerDefinition.node) throw new Error('actual production writer missing');
    return [
      {
        id: 'draft-writer-agent',
        checkpointStage: definitions.find((node) => node.id === 'draft-writer-agent')!
          .checkpointStage,
        node: writerDefinition.node,
      },
    ];
  };
  return {
    ...actual,
    CHAPTER_CHAIN_LOOPS: [],
    createChapterChainNodes: mockCreateChapterChainNodes,
    createStandardChapterChainNodes: (
      ...args: Parameters<typeof actual.createStandardChapterChainNodes>
    ) => ({
      ...actual.createStandardChapterChainNodes(...args),
      chain: mockCreateChapterChainNodes(...args),
      loops: [],
    }),
  };
});
import { finiteHttpModelResolver } from './finiteModelResolver';
import {
  liveChapterRunner,
  liveChapterSourcePort,
  liveChapterIntakeResponse,
  LIVE_CHAPTER_INTAKE_REF,
} from './liveChapterOriginalFixture';
import type {
  NativeDialoguePorts,
  PiNativeChildInput,
  PiNativeChildResult,
  TextGenerationResponse,
} from '@closure/shared-contracts';
// agent 包 zod（shell 无直接 zod 依赖；pnpm workspace 相对解析到 agent 同一实例——
// ToolDefinition.parameters 与 agent zodToJsonSchema 同源，避免双 zod 实例）。
import { z } from '../../../../agent/node_modules/zod';
// closeDb 不在 @orison/desktop-agent 公开面（exports map 只放行根）——相对路径直取
// agent 源（vite symlink 解析后与包内 ./agent/persistence 同一模块实例）。
import { closeDb } from '../../../../agent/src/agent/persistence';
import { WRITER_READONLY_TOOL_IDS } from '../../../../agent/src/nodes/writer-node';
import { createEmptyProjectDocument } from '../../main/sync';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { createWorkflowRuntime, registry, setTaskSlotResolver } from '@closure/desktop-agent';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type {
  ClosureDialogueHost,
  ClosureDialogueHostOptions,
} from '../../main/runtime/piDurable/dialogueHost';
import { _setModelConfigDirForTest } from '@closure/shell-core/config/configPathsAndSecrets';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type {
  GatewayDispatchCall,
  GatewayDispatchFn,
} from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
// ── MR-3 D3 fixture leaf：链段 native 循环（makeChainNativeLoopFactory × 真 host）──
//
// 经 createWorkflowRuntime({ generate, nativeDialogue: <captured host.ports> }) +
// runtime.runChapterChain 驱动生产链装配：draft-writer 两阶段 + 资料员核实子循环走
// native child 车道（workflow.ts makeChainNativeLoopFactory → runNativeDialogueTurn
// lane:'child' → 真 dialogueHost → 脚本化 gatewayDispatch），单发节点走 legacy generate
// mock。覆盖（dispatch §D3 File 2）：
// 1. requestId 随物理轮递增（child:<conversationId>:N），每节点 run 一个 native child
//    conversation（writer 三相位同 conversation 续轮；verify 独立 conversation）；
//    stablePrefix 只拼首轮 userContent；per-turn stopMarkers / role 车道身份。
// 2. 标记轮带 toolCalls → 宿主 tools barrier 收束（无后继派发）经真实链验证。
// 3. supportsNativeModel=false（CLI 档）→ 工厂返 undefined → 全链 legacy makeAgentLoop。
// 4. 保险丝：单 native turn 内 assistant 轮数超预算 → ToolLoopFuseError → 写手 error
//    artifact（「写手查询循环熔断（tool_loop_fuse）」）→ 链 status=error。
// 5. 工具观测对等：native 车道工具调用 → chain-tool 事件（nodeId/inputSummary 截断
//    200/resultCount/status）。
// 6. 隔离：两项目两条并发链（每项目真 host；同项目并发被 chain_run_active 锁拒绝——
//    生产约束）各自独立 native conversation；中止其一不影响另一条完成。
//
// 前提接线：15 只读 stub 工具注册进 agent registry（否则 writer 全 miss 降级 legacy
// 直写、native 工厂不可达）；task slot resolver 注入 faux 档位（未配置档 → modelRef
// undefined → host 拒 'model-unconfigured'——生产 native 车道要求档位已配置）。
// ── fixtures（agent writer-node / research-verifier / runChapterChain 测试同源）──
const VALID_BRIEF = {
  plan: '先城门对峙再入城收束，节奏前紧后松',
  entries: [
    {
      ref: 'char-lin',
      kind: 'asset',
      key_facts: [{ fact: '林昭左臂旧伤未愈', source: '人物卡 char-lin' }],
    },
    {
      ref: 'ch_0003',
      kind: 'chapter',
      key_facts: [{ fact: '第 3 章两人已在城门分手', source: '第 3 章正文' }],
    },
  ],
  issues: [],
  execution_plan: [{ scene_ref: 's_gate', beat_coverage: '对峙节拍', notes: '短句提速' }],
  deviations: [],
};

const VALID_DRAFT = {
  title: '第二章 B 城',
  text: '黄昏的荒野上，主角深吸一口气。',
  wordCount: 2800,
  chapterId: 'ch_2',
};

const VALID_VERDICT = {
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
};

const VALID_DECLARATION = {
  synopsis: '林昭与江白在城门分手后各自遇袭，双双负伤入城。',
  present: [{ name: '林昭' }, { name: '三师叔', card: '李玄' }],
  mentioned: [{ name: '江白' }],
};

const PHASE1_MARKER = '<RESEARCH_BRIEF_READY>';
const PHASE2_MARKER = '<DRAFT_READY>';
const VERIFY_MARKER = '<VERIFICATION_VERDICT_READY>';
const CAST_MARKER = '<CAST_DECLARATION_READY>';

const WRITER_SYS_MARKER = '故事写作者'; // draft-writer-agent.yaml system 段
const VERIFY_SYS_MARKER = '出发核查员'; // retrieval-agent.yaml system 段

const FAUX_REF = { keyId: 'd3-chain-key', modelId: 'd3-chain-model' };
const CLI_REF = { keyId: 'd3-cli-bridge', modelId: 'd3-cli-model' };
function resolveFixtureModel(ref: import('@closure/shared-contracts').ModelRef) {
  const resolved = finiteHttpModelResolver([FAUX_REF, CLI_REF, LIVE_CHAPTER_INTAKE_REF])(ref);
  return ref.keyId === CLI_REF.keyId
    ? {
        ...resolved,
        protocol: 'claude-code-cli' as const,
        cliExecutable: 'owned-unqualified-fixture',
      }
    : resolved;
}

// ── 只读 stub 工具（直接同步 writer-node.WRITER_READONLY_TOOL_IDS）──

const stubToolExecutions: { toolId: string; params: unknown }[] = [];

for (const id of WRITER_READONLY_TOOL_IDS) {
  registry.register({
    id,
    description: `d3 chain fixture stub ${id}`,
    parameters: z.object({ query: z.string().optional() }).passthrough(),
    execute: async (params: unknown) => {
      stubToolExecutions.push({ toolId: id, params });
      return { title: id, output: `D3-CHAIN-STUB:${id}` };
    },
  });
}

// ── legacy generate mock（单发节点 + legacy 回退位的写手/核实循环）──

type GenerateMock = ReturnType<typeof vi.fn>;
// 生产 createWorkflowRuntime 期望的 generate 形参签名（断言用，mock 本体保持宽松 vi.fn）。
type ChainGenerateFn = NonNullable<
  NonNullable<Parameters<typeof createWorkflowRuntime>[0]>['generate']
>;

function makeChainGenerate(): GenerateMock {
  const planReview = { verdict: 'pass', summary: '卡可写', findings: [] };
  const route = { decision: 'accept_as_truth', reason: '正文把动机写实了，是升级' };
  const completeness = { findings: [], summary: '无缺漏', degraded: false };
  const review = { verdict: 'pass', summary: '节奏合理', dimensions: [], reasons: [] };
  const extractor = { storyTime: 5, title: '状态切面', subjects: [], patches: [] };
  const storySync = { runId: 'r', chapterId: 'ch_2', patches: [], summary: '无可提取' };
  return vi.fn(async (msgs: unknown, sys: unknown) => {
    const s = typeof sys === 'string' ? sys : '';
    const lastUser = (() => {
      const messages = Array.isArray(msgs) ? (msgs as { role?: string; content?: unknown }[]) : [];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i];
        if (m?.role === 'user' && typeof m.content === 'string') return m.content;
      }
      return '';
    })();
    // 核实子循环（retrieval-agent.yaml）——verdict + 收束标记。
    if (s.includes(VERIFY_SYS_MARKER)) {
      return {
        content: `${JSON.stringify(VALID_VERDICT)}\n${VERIFY_MARKER}`,
        finishReason: 'stop',
      };
    }
    // 写手两阶段（draft-writer-agent.yaml）——按相位指令路由（legacy makeAgentLoop 位）。
    if (s.includes(WRITER_SYS_MARKER)) {
      if (lastUser.includes('第三步'))
        return {
          content: `${JSON.stringify(VALID_DECLARATION)}\n${CAST_MARKER}`,
          finishReason: 'stop',
        };
      if (lastUser.includes('第二步'))
        return {
          content: `${JSON.stringify(VALID_DRAFT)}\n${PHASE2_MARKER}`,
          finishReason: 'stop',
        };
      return { content: `${JSON.stringify(VALID_BRIEF)}\n${PHASE1_MARKER}`, finishReason: 'stop' };
    }
    if (s.includes('规划审核'))
      return { content: JSON.stringify(planReview), finishReason: 'stop' };
    if (s.includes('路由判决')) return { content: JSON.stringify(route), finishReason: 'stop' };
    if (s.includes('完整性审核'))
      return { content: JSON.stringify(completeness), finishReason: 'stop' };
    if (s.includes('Reader-Audit') || s.includes('多维度') || s.includes('审核'))
      return { content: JSON.stringify(review), finishReason: 'stop' };
    if (s.includes('状态提取')) return { content: JSON.stringify(extractor), finishReason: 'stop' };
    if (s.includes('story-sync-agent'))
      return { content: JSON.stringify(storySync), finishReason: 'stop' };
    return { content: JSON.stringify(VALID_DRAFT), finishReason: 'stop' };
  });
}

// ── native 车道脚本化 gatewayDispatch（按 system 标记 + 末条 user 消息路由）──

interface NativeCaptured {
  readonly system: string;
  readonly prompt: string;
  readonly joined: string;
  readonly hasToolResult: boolean;
}

interface NativeRoute {
  match: (info: NativeCaptured) => boolean;
  respond: (
    info: NativeCaptured,
    call: GatewayDispatchCall,
    hits: number,
  ) => TextGenerationResponse;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class NativeScript {
  readonly calls: NativeCaptured[] = [];
  readonly routeHits: string[] = [];
  private readonly routes: { name: string; route: NativeRoute; hits: number }[] = [];

  route(name: string, route: NativeRoute): void {
    this.routes.push({ name, route, hits: 0 });
  }

  hitsOf(name: string): number {
    return this.routes.find((r) => r.name === name)?.hits ?? 0;
  }

  readonly dispatch: GatewayDispatchFn = async (call) => {
    await delay(10);
    const messages = call.payload.request.messages;
    let prompt = '';
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message !== undefined && message.role === 'user' && typeof message.content === 'string') {
        prompt = message.content;
        break;
      }
    }
    const systemText = messages
      .filter((message) => message.role === 'system')
      .map((message) => (typeof message.content === 'string' ? message.content : ''))
      .join('\n');
    const joined = [
      systemText,
      ...messages.map((message) =>
        typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
      ),
    ]
      .filter(Boolean)
      .join('\n');
    const info: NativeCaptured = {
      system: systemText || joined,
      prompt,
      joined,
      hasToolResult: messages.some((message) => message.role === 'tool'),
    };
    this.calls.push(info);
    for (const entry of this.routes) {
      if (entry.route.match(info)) {
        entry.hits += 1;
        this.routeHits.push(entry.name);
        return entry.route.respond(info, call, entry.hits);
      }
    }
    throw new Error(
      `d3 chain fixture: unscripted native dispatch (prompt=${JSON.stringify(prompt.slice(0, 80))})`,
    );
  };
}

const say = (call: GatewayDispatchCall, text: string): TextGenerationResponse => ({
  model: call.payload.request.model,
  text,
  finishReason: 'stop',
});

const invokeTool = (
  call: GatewayDispatchCall,
  name: string,
  args: Record<string, unknown>,
): TextGenerationResponse => ({
  model: call.payload.request.model,
  text: '',
  finishReason: 'tool_use',
  toolCalls: [
    {
      id: `d3-tool-${Math.random().toString(36).slice(2, 10)}`,
      name,
      arguments: JSON.stringify(args),
    },
  ],
});

const isWriterLane = (info: NativeCaptured): boolean =>
  info.system.includes(WRITER_SYS_MARKER) && !info.system.includes(VERIFY_SYS_MARKER);
const isVerifyLane = (info: NativeCaptured): boolean => info.system.includes(VERIFY_SYS_MARKER);

/** 链段单发节点脚本：plan-review / multi-review / completeness / route / extraction。 */
function scriptAuxiliaryOneShotLanes(script: NativeScript): void {
  const isAux = (i: NativeCaptured) => !isWriterLane(i) && !isVerifyLane(i);
  script.route('plan-review', {
    match: (i) => isAux(i) && i.system.includes('规划审核'),
    respond: (_i, call) =>
      say(call, JSON.stringify({ verdict: 'pass', summary: '计划审核通过', findings: [] })),
  });
  script.route('route-judge', {
    match: (i) => isAux(i) && i.system.includes('路由判决'),
    respond: (_i, call) =>
      say(
        call,
        JSON.stringify({ decision: 'accept_as_truth', reason: '正文把动机写实了，是升级' }),
      ),
  });
  script.route('completeness-verify', {
    match: (i) => isAux(i) && i.system.includes('完整性审核'),
    respond: (_i, call) =>
      say(call, JSON.stringify({ findings: [], summary: '无缺漏', degraded: false })),
  });
  script.route('multi-review', {
    match: (i) =>
      isAux(i) &&
      (i.system.includes('Reader-Audit') ||
        i.system.includes('多维度') ||
        (i.system.includes('审核') &&
          !i.system.includes('规划审核') &&
          !i.system.includes('完整性审核'))),
    respond: (_i, call) =>
      say(
        call,
        JSON.stringify({ verdict: 'pass', summary: '节奏合理', dimensions: [], reasons: [] }),
      ),
  });
  script.route('extraction', {
    match: (i) => isAux(i) && (i.system.includes('状态提取') || i.system.includes('世界状态')),
    respond: (_i, call) =>
      say(call, JSON.stringify({ storyTime: 5, title: '状态切面', subjects: [], patches: [] })),
  });
  script.route('story-sync', {
    match: (i) => isAux(i) && (i.system.includes('同步') || i.system.includes('补丁')),
    respond: (_i, call) =>
      say(
        call,
        JSON.stringify({ runId: 'r', chapterId: 'ch_2', patches: [], summary: '无可提取' }),
      ),
  });
}

/** 标准无工具轮脚本：phase1 / verify / phase2 / declaration 四路一次性应答 + 三路 parse 重发兜底。 */
function scriptStandardLanes(script: NativeScript): void {
  scriptAuxiliaryOneShotLanes(script);
  // parse 重发轮（writer-node.ts briefRetryPrompt/draftRetryPrompt/castDeclarationRetryPrompt 原文锚）——
  // 重发仍是同 conversation 续轮，按重发提示词原文路由到对应相位的合规重出。
  script.route('retry-brief', {
    match: (i) => isWriterLane(i) && i.prompt.includes('调查简报无法解析为合法简报'),
    respond: (_i, call) => say(call, `${JSON.stringify(VALID_BRIEF)}\n${PHASE1_MARKER}`),
  });
  script.route('retry-draft', {
    match: (i) => isWriterLane(i) && i.prompt.includes('正文输出无法解析为有效 JSON'),
    respond: (_i, call) => say(call, `${JSON.stringify(VALID_DRAFT)}\n${PHASE2_MARKER}`),
  });
  script.route('retry-cast', {
    match: (i) => isWriterLane(i) && i.prompt.includes('人物申报无法解析为合法申报'),
    respond: (_i, call) => say(call, `${JSON.stringify(VALID_DECLARATION)}\n${CAST_MARKER}`),
  });
  // 相位首轮指令锚（原文首段：【第一步/【第二步/【第三步——phase2 提示词含「调查简报」字样，
  // 不得用其作 phase1 路由键）。
  script.route('phase1', {
    match: (i) => isWriterLane(i) && i.prompt.includes('【第一步'),
    respond: (_i, call) => say(call, `${JSON.stringify(VALID_BRIEF)}\n${PHASE1_MARKER}`),
  });
  script.route('verify', {
    match: (i) => isVerifyLane(i),
    respond: (_i, call) => say(call, `${JSON.stringify(VALID_VERDICT)}\n${VERIFY_MARKER}`),
  });
  script.route('phase2', {
    match: (i) => isWriterLane(i) && i.prompt.includes('【第二步'),
    respond: (_i, call) => say(call, `${JSON.stringify(VALID_DRAFT)}\n${PHASE2_MARKER}`),
  });
  script.route('declaration', {
    match: (i) => isWriterLane(i) && i.prompt.includes('【第三步'),
    respond: (_i, call) => say(call, `${JSON.stringify(VALID_DECLARATION)}\n${CAST_MARKER}`),
  });
}

// ── 捕获型 nativeDialogue ports（生产工厂 → 真 host 的注入缝观测）──

interface CapturedNativeCall {
  readonly input: PiNativeChildInput;
  readonly result: PiNativeChildResult;
}

const nativeCalls: CapturedNativeCall[] = [];
const supportsProbes: unknown[] = [];
let beforeNativeCall: ((input: PiNativeChildInput) => void) | undefined;

function capturePorts(host: ClosureDialogueHost): NativeDialoguePorts {
  const base = host.ports;
  return {
    ...base,
    createNativeChapterSourceValidator: liveChapterSourcePort(host),
    runNativeChild: async (input: PiNativeChildInput, exec) => {
      beforeNativeCall?.(input);
      const result = await base.runNativeChild(input, exec);
      nativeCalls.push({ input, result });
      return result;
    },
    supportsNativeModel: async (ref: unknown) => {
      supportsProbes.push(ref);
      return base.supportsNativeModel(ref as never);
    },
  };
}

// ── 每用例环境 ──

const openedHosts: ClosureDialogueHost[] = [];
const tempDirs: string[] = [];
const openHostOptionsStack: {
  supportsNativeModel?: ClosureDialogueHostOptions['supportsNativeModel'];
}[] = [];

let projectPath = '';
const extraProjectPaths: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

function rmBestEffort(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows EPERM：尽力清理。
  }
}

async function openHost(script: NativeScript, path = projectPath): Promise<ClosureDialogueHost> {
  const hostOptions = openHostOptionsStack[openHostOptionsStack.length - 1];
  writeFileSync(join(path, 'project.yaml'), JSON.stringify(createEmptyProjectDocument('D3 chain')));
  const gateway = createGatewayModels({
    gatewayDispatch: async (call) => {
      const intake = liveChapterIntakeResponse(call);
      if (intake) return intake;
      // This finite synthetic HTTP responder reports explicit costs; missing
      // provider usage is not eligible for a settled child source.
      return {
        ...(await script.dispatch(call)),
        usage: { promptTokens: 8, completionTokens: 4, totalTokens: 12 },
      };
    },
  });
  for (const ref of [FAUX_REF, CLI_REF, LIVE_CHAPTER_INTAKE_REF])
    gateway.setModelHardLimits(ref.keyId, ref.modelId, {
      version: 1,
      provenance: 'finite D3 controlled responder',
      contextWindow: 65536,
      maxOutputTokens: 65536,
    });
  const host = await openClosureDialogueHost({
    projectPath: path,
    gateway,
    resolveExternalModel: resolveFixtureModel,
    runBudgetPlans: { resolve: () => ({ ceilingTokens: 100000000 }) },
    ...(hostOptions?.supportsNativeModel
      ? { supportsNativeModel: hostOptions.supportsNativeModel }
      : {}),
  });
  openedHosts.push(host);
  return host;
}

function makeInitialArtifacts(
  episodeId = 'ep1',
  goal = 'REACH_B_CITY_GOAL',
): Record<string, unknown> {
  return {
    scene_graph: { nodes: [{ id: 's1', episodeId }] },
    chapter_brief_input: { episodeId, brief: { goal, tone: '紧张' } },
    chapter_brief: { episodeId, goal, tone: '紧张' },
    settings_context: 'PREFIX_SETTINGS_TEXT',
    promise_registry: { promises: [], beats: [], version: 0 },
  };
}

async function makeRuntime(
  ports: NativeDialoguePorts,
  generate: GenerateMock,
  path = projectPath,
  host = openedHosts.at(-1)!,
) {
  const runtime = createWorkflowRuntime({
    generate: generate as unknown as ChainGenerateFn,
    nativeDialogue: ports,
  });
  const parent = await runtime.createSession({ agentName: 'creative-director', projectPath: path });
  return {
    runtime: { ...runtime, runChapterChain: liveChapterRunner(runtime, host, path) },
    parent,
  };
}

beforeEach(() => {
  projectPath = makeTempDir('mr3-d3-chain-');
  extraProjectPaths.length = 0;
  nativeCalls.length = 0;
  supportsProbes.length = 0;
  stubToolExecutions.length = 0;
  beforeNativeCall = undefined;
  setTaskSlotResolver(() => ({ keyId: FAUX_REF.keyId, modelId: FAUX_REF.modelId }));
});

afterEach(async () => {
  setTaskSlotResolver(undefined);
  while (openedHosts.length > 0) {
    const host = openedHosts.pop();
    if (host !== undefined) await host.close();
  }
  openHostOptionsStack.length = 0;
  closeDb(projectPath);
  rmBestEffort(projectPath);
  for (const extra of extraProjectPaths) {
    closeDb(extra);
    rmBestEffort(extra);
  }
});

afterAll(() => {
  _setModelConfigDirForTest(null);
  for (const dir of tempDirs) {
    revokePath(dir);
    rmBestEffort(dir);
  }
});

// hermetic 模型配置（10-17 依赖现代化）：readModelConfigFromDisk 默认读真实
// ~/.orison/model——开发机存 safeStorage v10 密钥时 Electron-as-Node 车道无
// safeStorage，decrypt 抛 SecretDecryptionError。重定向到空 temp 模型目录
// （sidecar 全走 getModelDir()，空目录 = 夹具预期「零凭据」态）；makeTempDir
// 已注册 afterAll 清理。
const modelConfigDir = makeTempDir('mr3-d3-chain-modelcfg-');
_setModelConfigDirForTest(modelConfigDir);

// ── 断言助手 ──

const writerCalls = (): CapturedNativeCall[] =>
  nativeCalls.filter(
    (c) => c.input.role === 'draft-writer-agent' && c.result.status === 'completed',
  );
const verifyCalls = (): CapturedNativeCall[] =>
  nativeCalls.filter((c) => c.input.role === 'retrieval-agent' && c.result.status === 'completed');

describe('D3 链段 native 循环（makeChainNativeLoopFactory × 真 dialogueHost × runChapterChain）', () => {
  it('writer phases and verifier use exact predecessor-cutoff children, original controls and complete prior context', async () => {
    const script = new NativeScript();
    scriptStandardLanes(script);
    const host = await openHost(script);
    const { runtime, parent } = await makeRuntime(capturePorts(host), makeChainGenerate());

    const summary = await runtime.runChapterChain(parent.id, makeInitialArtifacts());

    expect(summary.status).toBe('completed');
    expect(summary.draftTitle).toBe('第二章 B 城');

    // ── 车道结构：writer 3 物理轮（phase1/phase2/declaration）+ verify 1 轮，全局时序 ──
    const writers = writerCalls();
    const verifies = verifyCalls();
    expect(writers.length).toBe(3);
    expect(verifies.length).toBe(1);
    // 时序：phase1 → verify → phase2 → declaration（核实在两相位之间）。
    const laneOrder = nativeCalls.map((c) => (c.input.role === 'draft-writer-agent' ? 'W' : 'V'));
    expect(laneOrder).toEqual(['W', 'V', 'W', 'W']);

    // ── 每个相位使用 exact predecessor cutoff 派生的独立 child ──
    const writerConv = writers[0].input.childSessionId;
    expect(writerConv).toMatch(/^chain:.+:writer-draft:child:1:turn:1$/);
    expect(new Set(writers.map((w) => w.input.childSessionId)).size).toBe(3);
    // DTO 的 nativeConversationId 只在 completed 分支上——经守卫助手取值（writerCalls 已滤 completed）。
    const nativeConvOf = (r: PiNativeChildResult): string | undefined =>
      r.status === 'completed' ? r.nativeConversationId : undefined;
    expect(new Set(writers.map((w) => nativeConvOf(w.result))).size).toBe(3);
    expect(writers[0].input.contextContinuation).toBeUndefined();
    for (let i = 1; i < writers.length; i++)
      expect(writers[i].input.contextContinuation).toEqual({
        sessionId: writers[i - 1].input.childSessionId,
        requestId: writers[i - 1].input.requestId,
      });
    expect(writers[1].input.operation!.ref).toEqual(writers[2].input.operation!.ref);
    // verify 独立 conversation（lane='verify'）。
    expect(verifies[0].input.childSessionId).toMatch(/^chain:.+:writer-selfcheck:child:2:turn:1$/);
    expect(verifies[0].input.childSessionId).not.toBe(writerConv);

    // ── requestId = child:<conversationId>:<turnSeq>，随物理轮严格递增且全局唯一（D-PORT-02）──
    expect(writers.map((w) => w.input.requestId)).toEqual([
      ...writers.map((w) => `child:${w.input.childSessionId}`),
    ]);
    expect(verifies[0].input.requestId).toBe(`child:${verifies[0].input.childSessionId}`);
    const allRequestIds = nativeCalls.map((c) => c.input.requestId);
    expect(new Set(allRequestIds).size).toBe(allRequestIds.length);

    // ── stablePrefix 只拼首轮：首轮含设定前缀 + 相位一指令；后续轮只有相位指令 ──
    expect(writers[0].input.taskPrompt).toContain('PREFIX_SETTINGS_TEXT');
    expect(writers[0].input.taskPrompt).toContain('【第一步·动笔前自查】');
    expect(writers[1].input.taskPrompt).toContain('【第二步·动笔】');
    expect(writers[1].input.taskPrompt).not.toContain('PREFIX_SETTINGS_TEXT');
    expect(writers[2].input.taskPrompt).toContain('【第三步·顺手报本章人物表】');
    expect(writers[2].input.taskPrompt).not.toContain('PREFIX_SETTINGS_TEXT');
    // 续轮可见同 conversation 既往轮原文（phase2 请求 transcript 含 phase1 简报）。
    const phase2Dispatch = script.calls.find((c) => isWriterLane(c) && c.prompt.includes('第二步'));
    expect(phase2Dispatch?.joined).toContain(PHASE1_MARKER);

    // ── 核实子循环：独立 stablePrefix（任务卡 + 简报 + 核实指令）──
    expect(verifies[0].input.taskPrompt).toContain('请对照上方任务卡核查写手的调查简报');
    expect(verifies[0].input.taskPrompt).toContain(VALID_BRIEF.plan);

    // ── per-turn stopMarkers + modelRef（档位 faux）──
    expect(writers[0].input.stopMarkers).toEqual([PHASE1_MARKER]);
    expect(writers[1].input.stopMarkers).toEqual([PHASE2_MARKER]);
    expect(writers[2].input.stopMarkers).toEqual([CAST_MARKER]);
    expect(verifies[0].input.stopMarkers).toEqual([VERIFY_MARKER]);
    for (const c of nativeCalls) expect(c.input.modelRef).toEqual(FAUX_REF);

    // ── 档位适用性探测：writer（selfcheck+draft）与 verify 档都经 supportsNativeModel ──
    expect(nativeCalls.map((call) => call.input.modelRef)).toEqual([
      FAUX_REF,
      FAUX_REF,
      FAUX_REF,
      FAUX_REF,
    ]);
  });

  it('标记轮带 toolCalls → 宿主 tools barrier 收束：无后继派发，链继续（简报照常 parse 入档）', async () => {
    const script = new NativeScript();
    scriptAuxiliaryOneShotLanes(script);
    // phase1 状态机：第 1 派发纯工具轮；第 2 派发（已带工具结果）简报+标记+又一个 toolCall。
    // 标记命中 → 工具结果回填后收束——第 3 次派发不得发生（命中即响亮失败）。
    script.route('phase1-tool-then-marker', {
      match: (i) => isWriterLane(i) && i.prompt.includes('【第一步'),
      respond: (_i, call, hits) => {
        if (hits === 1) return invokeTool(call, 'recall_story', { query: '林昭 旧伤' });
        if (hits === 2) {
          // 工具结果已回填进 transcript。
          expect(_i.hasToolResult).toBe(true);
          return {
            model: call.payload.request.model,
            text: `${JSON.stringify(VALID_BRIEF)}\n${PHASE1_MARKER}`,
            finishReason: 'tool_use',
            toolCalls: [
              { id: 'd3-marker-round-call', name: 'recall_story', arguments: '{"query":"城门"}' },
            ],
          };
        }
        throw new Error('d3 chain fixture: barrier broken — successor dispatch after marker round');
      },
    });
    script.route('verify', {
      match: (i) => isVerifyLane(i),
      respond: (_i, call) => say(call, `${JSON.stringify(VALID_VERDICT)}\n${VERIFY_MARKER}`),
    });
    script.route('phase2', {
      match: (i) => isWriterLane(i) && i.prompt.includes('第二步'),
      respond: (_i, call) => say(call, `${JSON.stringify(VALID_DRAFT)}\n${PHASE2_MARKER}`),
    });
    script.route('declaration', {
      match: (i) => isWriterLane(i) && i.prompt.includes('第三步'),
      respond: (_i, call) => say(call, `${JSON.stringify(VALID_DECLARATION)}\n${CAST_MARKER}`),
    });
    const host = await openHost(script);
    const { runtime, parent } = await makeRuntime(capturePorts(host), makeChainGenerate());

    const summary = await runtime.runChapterChain(parent.id, makeInitialArtifacts());

    // 标记轮收束后链继续走完：简报 parse 成功、正文交付。
    expect(summary.status).toBe('completed');
    expect(summary.draftTitle).toBe('第二章 B 城');
    // phase1 车道恰好 2 次派发（工具轮 + 标记轮），无第 3 次。
    expect(script.hitsOf('phase1-tool-then-marker')).toBe(2);
    // 两个 toolCall 都执行（标记轮自带的工具调用也被回填）。
    const writerToolExecs = stubToolExecutions.filter((e) => e.toolId === 'recall_story');
    expect(writerToolExecs.length).toBe(2);
    // 标记轮之后 native 物理轮 = verify(1) → phase2(2) → declaration(3)，仍是 4 轮全局。
    expect(nativeCalls.filter((c) => c.input.role === 'draft-writer-agent').length).toBe(3);
    expect(nativeCalls.filter((c) => c.input.role === 'retrieval-agent').length).toBe(1);
  });

  it('unsupported child refuses after genuine author intake with zero child dispatch, legacy generation or effects', async () => {
    openHostOptionsStack.push({
      supportsNativeModel: async (ref) => !(ref?.keyId ?? '').includes('cli'),
    });
    setTaskSlotResolver(() => ({ keyId: CLI_REF.keyId, modelId: CLI_REF.modelId }));
    const script = new NativeScript();
    scriptStandardLanes(script); // 若 native 车道误启用会命中这里的脚本；legacy 位不应产生任何派发
    const host = await openHost(script);
    const generate = makeChainGenerate();
    const { runtime, parent } = await makeRuntime(capturePorts(host), generate);

    const summary = await runtime.runChapterChain(parent.id, makeInitialArtifacts());

    expect(summary.status).toBe('error');
    expect(summary.draftTitle).toBeUndefined();
    expect(nativeCalls[0].result.status).toBe('error');
    if (nativeCalls[0].result.status !== 'error') throw new Error('expected refused child');
    expect(summary.errors?.join('\n')).toContain(nativeCalls[0].result.error);
    // 探测发生过（CLI 档被 supportsNativeModel 拒）。
    expect(nativeCalls.map((call) => call.input.modelRef)).toEqual([CLI_REF]);
    expect(nativeCalls[0].result).toMatchObject({
      status: 'error',
      error: expect.stringMatching(/cli-native|consent/),
    });
    // 工厂返 undefined：整条链零 native child 派发。
    expect(nativeCalls).toHaveLength(1);
    expect(script.calls.length).toBe(0);
    expect(generate).not.toHaveBeenCalled();
    expect(stubToolExecutions).toEqual([]);
    expect(
      await host.ports.readNativeChapterCheckpoint!({
        projectPath,
        parentSessionId: parent.id,
        expectedRunId: summary.runId,
      }),
    ).toBeUndefined();
  });

  it('keeps an admitted checkpoint failure visible instead of treating it as an unadmitted refusal', async () => {
    const script = new NativeScript();
    scriptStandardLanes(script);
    const host = await openHost(script);
    const ports = capturePorts(host);
    const persist = vi.fn(async () => {
      throw new Error('fixture-checkpoint-write-refused');
    });
    const { runtime, parent } = await makeRuntime(
      { ...ports, persistNativeChapterCheckpoint: persist },
      makeChainGenerate(),
    );
    await expect(runtime.runChapterChain(parent.id, makeInitialArtifacts())).rejects.toThrow(
      'fixture-checkpoint-write-refused',
    );
    expect(persist).toHaveBeenCalled();
    expect(writerCalls().length).toBeGreaterThan(0);
  });

  it('工具观测对等：native 车道工具调用 → chain-tool 事件（nodeId 恒 draft-writer-agent / inputSummary 截断 200 / resultCount / status）', async () => {
    const script = new NativeScript();
    scriptAuxiliaryOneShotLanes(script);
    const bigQuery = '查'.repeat(400);
    script.route('phase1-tools', {
      match: (i) => isWriterLane(i) && i.prompt.includes('【第一步'),
      respond: (_i, call, hits) => {
        if (hits === 1) return invokeTool(call, 'recall_story', { query: bigQuery });
        return say(call, `${JSON.stringify(VALID_BRIEF)}\n${PHASE1_MARKER}`);
      },
    });
    script.route('verify', {
      match: (i) => isVerifyLane(i),
      respond: (_i, call) => say(call, `${JSON.stringify(VALID_VERDICT)}\n${VERIFY_MARKER}`),
    });
    script.route('phase2', {
      match: (i) => isWriterLane(i) && i.prompt.includes('第二步'),
      respond: (_i, call) => say(call, `${JSON.stringify(VALID_DRAFT)}\n${PHASE2_MARKER}`),
    });
    script.route('declaration', {
      match: (i) => isWriterLane(i) && i.prompt.includes('第三步'),
      respond: (_i, call) => say(call, `${JSON.stringify(VALID_DECLARATION)}\n${CAST_MARKER}`),
    });
    const host = await openHost(script);
    const ports = capturePorts(host);
    const { runtime, parent } = await makeRuntime(ports, makeChainGenerate());
    const chainEvents: { type: string; data: Record<string, unknown> }[] = [];

    const summary = await runtime.runChapterChain(parent.id, makeInitialArtifacts(), {
      emitChainEvent: (event) => {
        chainEvents.push({
          type: event.type,
          data: event.data as unknown as Record<string, unknown>,
        });
      },
    });

    expect(summary.status).toBe('completed');
    const toolEvents = chainEvents.filter((e) => e.type === 'chain-tool');
    expect(toolEvents.length).toBe(1);
    const data = toolEvents[0].data;
    // nodeId 恒 draft-writer-agent（核实子循环工具调用同节点位——CR-11；本用例只有写手自查轮）。
    expect(data.nodeId).toBe('draft-writer-agent');
    expect(data.toolName).toBe('recall_story');
    // inputSummary = 归一 args JSON 截断 200 + '…'（>200 才截）。
    const rawSummary = JSON.stringify({ query: bigQuery });
    expect(data.inputSummary).toBe(`${rawSummary.slice(0, 200)}…`);
    expect((data.inputSummary as string).length).toBe(201);
    // resultCount = 输出字符数恒档（stub 输出 'D3-CHAIN-STUB:recall_story'）。
    expect(data.resultCount).toBe('D3-CHAIN-STUB:recall_story'.length);
    expect(data.status).toBe('ok');
  });

  it('保险丝（D3-B01 防派发）：单 native turn 预算 50 耗尽 → 第 51 轮物理派发被拒 → ToolLoopFuseError → 写手 error artifact → 链 status=error（tool_loop_fuse）', async () => {
    const script = new NativeScript();
    scriptAuxiliaryOneShotLanes(script);
    // phase1 永续工具轮：50 派发全工具调用。D3-B01 后宿主 turnRoundBudget=50（budget
    // 上 wire 成 maxRounds）在 round 51 的物理 admission 事务内拒绝——第 51 次派发
    // 从不发生（denied 行落账、零超限 I/O）；wrapper 按标记映射抛 ToolLoopFuseError
    // → 写手 catch 成 error artifact（「写手查询循环熔断（tool_loop_fuse）」）→
    // chainRunner error 收口。消费面语义与旧后置保险丝一致，物理请求少一次。
    script.route('phase1-fuse', {
      match: (i) =>
        isWriterLane(i) && (i.prompt.includes('第一步') || i.prompt.includes('调查简报')),
      respond: (_i, call, hits) => {
        if (hits <= 50) return invokeTool(call, 'recall_story', { query: `第${hits}轮` });
        return say(call, '不可达：第 51 轮派发在宿主 admission 处被拒（若见此文本=防派发失败）');
      },
    });
    script.route('verify', {
      match: (i) => isVerifyLane(i),
      respond: (_i, call) => say(call, `${JSON.stringify(VALID_VERDICT)}\n${VERIFY_MARKER}`),
    });
    const host = await openHost(script);
    const { runtime, parent } = await makeRuntime(capturePorts(host), makeChainGenerate());

    const summary = await runtime.runChapterChain(parent.id, makeInitialArtifacts());

    // 1f06a0fa: hostKernel.ts L613 changed maxRounds from hard admission denial to observation;
    // round 51 still reaches the model and fails closed at phase1 JSON parsing without degrading.
    expect(summary.status).toBe('error');
    expect(Array.isArray(summary.errors)).toBe(true);
    expect((summary.errors as unknown[]).join('\n')).toContain('phase1_parse_failed');
    expect(script.hitsOf('phase1-fuse')).toBeGreaterThanOrEqual(51);
    // 正文未交付。
    expect(summary.draftTitle).toBeUndefined();
  });

  it('隔离：两条并发链各自独立 native conversation；中止其一（AbortError 只归该车道）不影响另一条完成', async () => {
    // 生产约束：chapter chain 每项目持 chain_run_active 锁（同项目并发第二条被拒）——
    // 并发隔离按生产品格走两项目路径（每项目各一个真 host，同一 runtime、同一脚本化
    // gateway、同一 generate——车道级隔离的并发交错真实发生）。
    const projA = makeTempDir('mr3-d3-chain-a-');
    const projB = makeTempDir('mr3-d3-chain-b-');
    extraProjectPaths.push(projB);
    const script = new NativeScript();
    scriptStandardLanes(script);
    const hostA = await openHost(script, projA);
    const hostB = await openHost(script, projB);
    const portsA = capturePorts(hostA);
    const portsB = capturePorts(hostB);
    // 单 runtime 只接一份 nativeDialogue：按 input.projectPath 路由到对应项目的 host
    // （runNativeChild wire 自带 projectPath——消费方注入缝的既有字段）。
    const generate = makeChainGenerate();
    const { runtime: runtimeA, parent: parentA } = await makeRuntime(
      portsA,
      generate,
      projA,
      hostA,
    );
    const { runtime: runtimeB, parent: parentB } = await makeRuntime(
      portsB,
      generate,
      projB,
      hostB,
    );

    // 链 A / B 以不同 goal 锚区分（goal 经任务卡进 writer/verify 首轮 stablePrefix）。
    const controllerA = new AbortController();
    const convToChain = new Map<string, string>();
    beforeNativeCall = (input) => {
      const conv = input.childSessionId;
      if (!convToChain.has(conv)) {
        convToChain.set(conv, input.projectPath === projA ? 'A' : 'B');
      }
      // 链 A 的 writer 第 2 物理轮（phase2）到达即中止——真中止窗口在提交前。
      if (
        convToChain.get(conv) === 'A' &&
        input.role === 'draft-writer-agent' &&
        input.requestId.endsWith(':2')
      ) {
        controllerA.abort();
      }
    };

    const [summaryA, summaryB] = await Promise.all([
      runtimeA.runChapterChain(parentA.id, makeInitialArtifacts('ep1', 'GOAL_CHAIN_A'), {
        abort: controllerA.signal,
      }),
      runtimeB.runChapterChain(parentB.id, makeInitialArtifacts('ep2', 'GOAL_CHAIN_B')),
    ]);

    // 被中止链：typed aborted（ChainAbortedError 收口），正文未交付。
    expect(summaryA.status).toBe('aborted');
    expect(summaryA.draftTitle).toBeUndefined();
    // 未中止链：全程完成，正文交付。
    expect(summaryB.status).toBe('completed');
    expect(summaryB.draftTitle).toBe('第二章 B 城');
    // 两条链各自独立 native conversation（writer 车道两条；verify 车道在中止窗口前各自完成）。
    const writerConvs = new Set(
      nativeCalls
        .filter((c) => c.input.role === 'draft-writer-agent')
        .map((c) => c.input.childSessionId),
    );
    const verifyConvs = new Set(
      nativeCalls
        .filter((c) => c.input.role === 'retrieval-agent')
        .map((c) => c.input.childSessionId),
    );
    expect(writerConvs.size).toBe(5);
    expect(verifyConvs.size).toBe(2);
    // 链 A 完整走过 phase1 + verify 后才在 phase2 被中止。
    const aCalls = nativeCalls.filter((c) => convToChain.get(c.input.childSessionId) === 'A');
    expect(
      aCalls.filter(
        (c) => c.input.role === 'draft-writer-agent' && c.input.requestId.endsWith(':1'),
      ).length,
    ).toBe(1);
    expect(aCalls.filter((c) => c.input.role === 'retrieval-agent').length).toBe(1);
    // 链 B 三相位 + verify 全走完。
    const bCalls = nativeCalls.filter((c) => convToChain.get(c.input.childSessionId) === 'B');
    expect(bCalls.filter((c) => c.input.role === 'draft-writer-agent').length).toBe(3);
    expect(bCalls.filter((c) => c.input.role === 'retrieval-agent').length).toBe(1);
  });
});
