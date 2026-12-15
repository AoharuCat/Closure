import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  FIRST_QUESTION_WRITE_BLOCK_MESSAGE,
  PENDING_QUESTION_WRITE_BLOCK_MESSAGE,
  methodologyRouteBlockMessage,
} from '../src/runtime/toolPolicy';
import { executeModelToolCall } from '../src/gateway/pipeline';
import { __clearGatewayServicesForTest, installGatewayServices } from '../src/gateway/seam';
import {
  __clearExternalManifestsForTest,
  registerExternalToolManifest,
} from '../src/gateway/manifests';
import type { GatewayActiveSkillSnapshot, MethodologyGateSnapshot } from '../src/gateway/types';
import type {
  ExternalConfirmationRequest,
  GatewayEffectRecord,
  GatewayEffectSettlement,
  GatewayInvocationBeginRequest,
  GatewayInvocationBeginResult,
} from '../src/gateway/seam';
import type { ToolCall, ToolContext, ToolDefinition } from '../src/types';
import { SHELL_EFFECT_EVIDENCE_ADAPTER, type ToolEffectEvidence } from '../src/types';
import type { SessionPermissionMode } from '../src/runtime/toolPolicy';

// ─────────────────────────────────────────────────────────────────────────────
// MR-1 S2 策略对拍（B01/B03 + AC-02 + B06 容错 + durable 落账缝）——模型起源
// 唯一派发管线 executeModelToolCall 的门序与语义。runLoop 派发段原样收拢后的
// 回归锚：门序 A→C→B→assertToolAllowed→find→检疫→parse→tier→selfReview→execute，
// 与 9.3 W4 / R8 / CR-001 / CR-002 既有锚（methodology-write-gate / loop.auto-apply-gate）
// 同判据不同 seam——本文件钉「收拢零语义漂移」。
// ─────────────────────────────────────────────────────────────────────────────

function makeCtx(): ToolContext {
  return {
    sessionId: 'sess-gw-pipeline',
    projectPath: 'C:/tmp/gw-proj',
    abort: new AbortController().signal,
  };
}

function makeTool(
  id: string,
  log: string[],
  output = 'stub-ok',
  evidence?: ToolEffectEvidence,
): ToolDefinition {
  return {
    id,
    description: `stub ${id}`,
    parameters: z.object({}).passthrough(),
    execute: async (params: any) => {
      log.push(`${id}:${JSON.stringify(params)}`);
      // A2：evidence 参数存在时随结果回传（正路径：注册 adapter + 第一方证据 → applied）。
      return evidence ? { title: id, output, effectEvidence: evidence } : { title: id, output };
    },
  };
}

/** A1 残余修复：occurrence 身份 = 宿主 sourceMessageId + callIndex（provider callId 不参与——同 callId 的不同源消息是两个合法操作）。 */
let callSeq = 0;
function makeCall(name: string, args: unknown): ToolCall {
  callSeq += 1;
  return {
    id: `call-${callSeq}`,
    name,
    arguments: typeof args === 'string' ? args : JSON.stringify(args),
  };
}

const NO_SKILL: GatewayActiveSkillSnapshot = {};
const CALM: MethodologyGateSnapshot = {
  pendingQuestionAtDispatch: false,
  batchHasAskAuthor: false,
  historyHasUnansweredAskAuthor: false,
  answeredAskAuthorCount: 0,
};

function run(input: {
  call: ToolCall;
  visibleTools: ToolDefinition[];
  sessionMode?: SessionPermissionMode;
  activeSkill?: GatewayActiveSkillSnapshot;
  methodology?: MethodologyGateSnapshot;
  /** A1：宿主持久化源消息 id（缺省单消息档）。 */
  sourceMessageId?: string;
  /** A1：消息内调用序（缺省 0）。 */
  callIndex?: number;
  ctx?: Partial<ToolContext>;
}) {
  return executeModelToolCall({
    call: input.call,
    ctx: { ...makeCtx(), ...input.ctx },
    visibleTools: input.visibleTools,
    sessionMode: input.sessionMode,
    activeSkill: input.activeSkill ?? NO_SKILL,
    methodology: input.methodology ?? CALM,
    sessionId: 'sess-gw-pipeline',
    sourceMessageId: input.sourceMessageId ?? 'msg-pipeline-1',
    callIndex: input.callIndex ?? 0,
  });
}

let log: string[];
beforeEach(() => {
  log = [];
});
afterEach(() => {
  __clearGatewayServicesForTest();
  __clearExternalManifestsForTest();
});

/** A1/A8 宿主 beginInvocation 模拟（occurrence 首见铸造，重投递 in-flight）。 */
function hostBeginInvocation() {
  let seq = 0;
  const minted = new Map<string, string>();
  const fn = async (req: GatewayInvocationBeginRequest): Promise<GatewayInvocationBeginResult> => {
    const existing = minted.get(req.occurrenceKey);
    if (existing) return { status: 'in-flight', invocationId: existing };
    const invocationId = `inv-pipe-${(seq += 1)}`;
    minted.set(req.occurrenceKey, invocationId);
    return { status: 'started', invocationId };
  };
  return fn;
}

describe('B03 方法论写门（模型车道收拢对拍）', () => {
  it('规则 A：pending 提问未答 → 写类拦，等作者作答文案，不执行', async () => {
    const tool = makeTool('creative_brief_update', log);
    const result = await run({
      call: makeCall('creative_brief_update', { summary: 'x' }),
      visibleTools: [tool],
      sessionMode: 'execution',
      activeSkill: { kind: 'methodology', produces: 'scene-design' },
      methodology: { ...CALM, pendingQuestionAtDispatch: true },
    });
    expect(result.content).toBe(PENDING_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(result.toolResults[0]?.output).toBe(PENDING_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(log).toEqual([]);
  });

  it('规则 A：同批 ask_author 抢跑（batchHasAskAuthor）与历史缺口（historyHasUnansweredAskAuthor）同拦', async () => {
    const tool = makeTool('creative_brief_update', log);
    for (const methodology of [
      { ...CALM, batchHasAskAuthor: true },
      { ...CALM, historyHasUnansweredAskAuthor: true },
    ]) {
      log.length = 0;
      const result = await run({
        call: makeCall('creative_brief_update', {}),
        visibleTools: [tool],
        sessionMode: 'execution',
        activeSkill: { kind: 'methodology', produces: 'scene-design' },
        methodology,
      });
      expect(result.content).toBe(PENDING_QUESTION_WRITE_BLOCK_MESSAGE);
      expect(log).toEqual([]);
    }
  });

  it('规则 A：read 类不受写门影响（提问期间照常执行）', async () => {
    const tool = makeTool('read_file', log);
    const result = await run({
      call: makeCall('read_file', { path: 'a' }),
      visibleTools: [tool],
      activeSkill: { kind: 'methodology', produces: 'scene-design' },
      methodology: { ...CALM, pendingQuestionAtDispatch: true },
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('规则 C：设计类 produces 且已答 0 问 → 先问后写时序闸拦', async () => {
    const tool = makeTool('scene_graph_update', log);
    const result = await run({
      call: makeCall('scene_graph_update', { autoApply: false }),
      visibleTools: [tool],
      sessionMode: 'execution',
      activeSkill: { kind: 'methodology', produces: 'scene-design' },
      methodology: CALM,
    });
    expect(result.content).toBe(FIRST_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(log).toEqual([]);
  });

  it('规则 B：已答 ≥1 但工具不在 produces 路由内 → 路由门拦 + 指路消息；路由内工具放行', async () => {
    const offRoute = makeTool('outline_update', log);
    const blocked = await run({
      call: makeCall('outline_update', { autoApply: false }),
      visibleTools: [offRoute],
      sessionMode: 'execution',
      activeSkill: { kind: 'methodology', produces: 'scene-design' },
      methodology: { ...CALM, answeredAskAuthorCount: 1 },
    });
    expect(blocked.content).toBe(methodologyRouteBlockMessage('outline_update', 'scene-design'));
    expect(blocked.toolResults[0]?.output).toContain('scene_graph_update');
    expect(log).toEqual([]);

    const onRoute = makeTool('scene_graph_update', log);
    const passed = await run({
      call: makeCall('scene_graph_update', { autoApply: false }),
      visibleTools: [onRoute],
      sessionMode: 'execution',
      activeSkill: { kind: 'methodology', produces: 'scene-design' },
      methodology: { ...CALM, answeredAskAuthorCount: 1 },
    });
    expect(passed.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('词表外自由 produces：C/B 双不拦（词表是策展先验非门禁）', async () => {
    const tool = makeTool('creative_brief_update', log);
    const result = await run({
      call: makeCall('creative_brief_update', {}),
      visibleTools: [tool],
      sessionMode: 'execution',
      activeSkill: { kind: 'methodology', produces: 'custom-free-form' },
      methodology: CALM,
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });
});

describe('B01 白名单/档位（assertToolAllowed 对拍）', () => {
  it('readonly：write 类拒', async () => {
    const tool = makeTool('creative_brief_update', log);
    const result = await run({
      call: makeCall('creative_brief_update', {}),
      visibleTools: [tool],
      sessionMode: 'readonly',
    });
    expect(result.content).toContain('requires an authorized execution scope');
    expect(log).toEqual([]);
  });

  it('suggest：write 类拒（requires auto mode）', async () => {
    const tool = makeTool('save_craft_doc', log);
    const result = await run({
      call: makeCall('save_craft_doc', {}),
      visibleTools: [tool],
      sessionMode: 'suggest',
    });
    expect(result.content).toContain('requires an authorized execution scope');
    expect(log).toEqual([]);
  });

  it('skill 白名单外的工具拒（not allowed by active skill）', async () => {
    const tool = makeTool('creative_brief_update', log);
    const result = await run({
      call: makeCall('creative_brief_update', {}),
      visibleTools: [tool],
      sessionMode: 'execution',
      activeSkill: { allowedTools: ['scene_graph_update'] },
    });
    expect(result.content).toContain('not allowed by active skill');
    expect(log).toEqual([]);
  });

  it('auto：write 类放行执行', async () => {
    const tool = makeTool('creative_brief_update', log);
    const result = await run({
      call: makeCall('creative_brief_update', { summary: 's' }),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });
});

describe('B01 执行作用域与参数归一（现行 Workbench 契约对拍）', () => {
  it('execution 档 diff 首发直接执行并归一 autoApply:true（无 selfReviewConfirmed 重发门）', async () => {
    const tool = makeTool('scene_graph_update', log);
    const result = await run({
      call: makeCall('scene_graph_update', { patches: [] }),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toEqual(['scene_graph_update:{"patches":[],"autoApply":true}']);
  });

  it('suggest / discussion / readonly 非 execution 档 diff 工具被拒（零执行），auto 与 execution 对等放行', async () => {
    const tool = makeTool('scene_graph_update', log);
    for (const mode of ['suggest', 'discussion', 'readonly'] as const) {
      log.length = 0;
      const result = await run({
        call: makeCall('scene_graph_update', { autoApply: true }),
        visibleTools: [tool],
        sessionMode: mode,
      });
      expect(result.content).toContain('requires an authorized execution scope');
      expect(log).toEqual([]);
    }
    log.length = 0;
    const autoResult = await run({
      call: makeCall('scene_graph_update', { patches: [] }),
      visibleTools: [tool],
      sessionMode: 'auto',
    });
    expect(autoResult.content).toBe('stub-ok');
    expect(log).toEqual(['scene_graph_update:{"patches":[],"autoApply":true}']);
  });
});

describe('AC-02 manifest 检疫门（模型车道）', () => {
  it('legacy（未装配服务）→ 未知 id 借 visibleTools 命中照常执行（旧行为零检查）', async () => {
    const tool = makeTool('ghost_tool_xyz', log);
    const result = await run({ call: makeCall('ghost_tool_xyz', {}), visibleTools: [tool] });
    expect(result.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('compat + shellToolIds 注入 → 未知 id 检疫（不展示可执行面之外的工具不得执行）', async () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    const tool = makeTool('ghost_tool_xyz', log);
    const result = await run({ call: makeCall('ghost_tool_xyz', {}), visibleTools: [tool] });
    expect(result.content).toContain('no registered capability manifest');
    expect(result.content).toContain('Error:');
    expect(log).toEqual([]);
  });

  it('可见集缺失 → not found（与检疫门分立）', async () => {
    const result = await run({ call: makeCall('read_file', {}), visibleTools: [] });
    expect(result.content).toContain('not found');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AC-02 follow-up（第三轮）：**已登记**外部 manifest 的能力分类 + scope 门。
// 缺口形态：登记合法 mutation manifest 后，classifyTool 对 mcp:* 未知名缺省 read →
// readonly/suggest 放行；manifestQuarantineError 只拒「未登记」id → 已登记 id 穿透。
// 修法：登记 manifest 的 effects 经宿主单源映射进 classifyTool（新增名不再获得 read
// 缺省特权）+ 登记 binding 的项目 scope 门（fail-closed）。legacy 档零新检查（基线不变）。
// ─────────────────────────────────────────────────────────────────────────────
describe('AC-02 follow-up：已登记外部 manifest 能力分类 + scope 门（模型车道）', () => {
  // 确认门正控制（B7/F09 修复轮：确认绑定 invocation → durable record + 宿主 begin
  // 必供给）：本组维度测试（分类/scope/档位/自审）测的是确认门**之后**的闸，宿主确认
  // 按「已批准 + approvalRef」供给（host-grant manifest 的执行前提），确认门自身的
  // 拒/批准形态由下方专项 describe 覆盖——两不互代的正/负控分离。
  function compatServices() {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      shellToolIds: ['read_file'],
      beginInvocation: hostBeginInvocation(),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
      resolveExternalConfirmation: () => ({
        status: 'approved',
        approvalRef: 'approval:dim-tests',
      }),
    });
  }

  const MUTATOR = {
    id: 'mcp:srv:mutator',
    revision: 'rev-1',
    effects: ['write'],
    allowedScope: 'remote-resource',
    inputSchema: { type: 'object' },
    replay: 'never',
    concurrency: 'resource-serialized',
    confirmation: 'host-grant',
    trustedPolicyMetadata: false,
  };
  const DELETER = { ...MUTATOR, id: 'mcp:srv:deleter', effects: ['destructive'] };
  const LOOKUP = {
    ...MUTATOR,
    id: 'mcp:srv:lookup',
    effects: ['network-read'],
    replay: 'safe-read',
    concurrency: 'read-parallel',
  };
  const PATCHER = { ...MUTATOR, id: 'mcp:srv:patcher', effects: ['propose-patch'] };

  it('复现缺口主断言：compat 下已登记 write 外部工具 → readonly 拒（不因新名字获得 read 缺省类），handler 零执行', async () => {
    compatServices();
    registerExternalToolManifest(MUTATOR);
    const tool = makeTool(MUTATOR.id, log);
    const result = await run({
      call: makeCall(MUTATOR.id, {}),
      visibleTools: [tool],
      sessionMode: 'readonly',
    });
    expect(result.content).toContain('requires an authorized execution scope');
    expect(log).toEqual([]);
  });

  it('suggest 拒 write（requires auto mode）；auto 正控制：执行成功', async () => {
    compatServices();
    registerExternalToolManifest(MUTATOR);
    const tool = makeTool(MUTATOR.id, log);
    const denied = await run({
      call: makeCall(MUTATOR.id, {}),
      visibleTools: [tool],
      sessionMode: 'suggest',
    });
    expect(denied.content).toContain('requires an authorized execution scope');
    expect(log).toEqual([]);
    const allowed = await run({
      call: makeCall(MUTATOR.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(allowed.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('destructive 效果 → dangerous 类（suggest 拒 requires auto mode）', async () => {
    compatServices();
    registerExternalToolManifest(DELETER);
    const tool = makeTool(DELETER.id, log);
    const result = await run({
      call: makeCall(DELETER.id, {}),
      visibleTools: [tool],
      sessionMode: 'suggest',
    });
    expect(result.content).toContain('requires an authorized execution scope');
    expect(log).toEqual([]);
  });

  it('legacy 基线：未装配服务 → 已登记 mutation 在 readonly 照常执行（零新检查）', async () => {
    registerExternalToolManifest(MUTATOR);
    const tool = makeTool(MUTATOR.id, log);
    const result = await run({
      call: makeCall(MUTATOR.id, {}),
      visibleTools: [tool],
      sessionMode: 'readonly',
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('read 效果外部工具正控制：readonly 正常执行（分类不误伤只读外部件）', async () => {
    compatServices();
    registerExternalToolManifest(LOOKUP);
    const tool = makeTool(LOOKUP.id, log);
    const result = await run({
      call: makeCall(LOOKUP.id, {}),
      visibleTools: [tool],
      sessionMode: 'readonly',
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('propose-patch 外部件吃执行作用域门 + 参数归一（同 diff 家族语义）', async () => {
    compatServices();
    registerExternalToolManifest(PATCHER);
    const tool = makeTool(PATCHER.id, log);
    // 非 execution 档（suggest）→ 拒执行
    const suggestRun = await run({
      call: makeCall(PATCHER.id, { autoApply: true }),
      visibleTools: [tool],
      sessionMode: 'suggest',
    });
    expect(suggestRun.content).toContain('requires an authorized execution scope');
    expect(log).toEqual([]);
    // execution 档直接执行并归一 autoApply:true
    const execRun = await run({
      call: makeCall(PATCHER.id, { patch: 'p1' }),
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-pipeline-2',
    });
    expect(execRun.content).toBe('stub-ok');
    expect(JSON.parse(log[0].slice(log[0].indexOf('{'))).autoApply).toBe(true);
  });

  it('skill 白名单收紧：allowedTools 不含外部件 → not allowed by active skill', async () => {
    compatServices();
    registerExternalToolManifest(MUTATOR);
    const tool = makeTool(MUTATOR.id, log);
    const result = await run({
      call: makeCall(MUTATOR.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
      activeSkill: { allowedTools: ['read_file'] },
    });
    expect(result.content).toContain('not allowed by active skill');
    expect(log).toEqual([]);
  });

  it('skill permission 取严：session auto + skill suggest → requires auto mode', async () => {
    compatServices();
    registerExternalToolManifest(MUTATOR);
    const tool = makeTool(MUTATOR.id, log);
    const result = await run({
      call: makeCall(MUTATOR.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
      activeSkill: { permission: 'suggest' },
    });
    expect(result.content).toContain('requires an authorized execution scope');
    expect(log).toEqual([]);
  });

  it('方法论 A 闸：pending 提问未答 → 已登记外部 write 同被拦（isWriteClassTool 吃同一分类）', async () => {
    compatServices();
    registerExternalToolManifest(MUTATOR);
    const tool = makeTool(MUTATOR.id, log);
    const result = await run({
      call: makeCall(MUTATOR.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
      activeSkill: { kind: 'methodology' },
      methodology: { ...CALM, pendingQuestionAtDispatch: true },
    });
    expect(result.content).toContain(PENDING_QUESTION_WRITE_BLOCK_MESSAGE);
    expect(log).toEqual([]);
  });

  it('scope 门（allowedScope=project）：绑定当前项目 → 执行；绑定他项目 → 拒；无绑定（不可证）→ 拒', async () => {
    compatServices();
    registerExternalToolManifest(
      { ...MUTATOR, allowedScope: 'project' },
      {
        projectPath: 'C:/tmp/gw-proj',
        workbenchTargets: () => [{ domain: 'file', id: 'notes.md' }],
      },
    );
    const tool = makeTool(MUTATOR.id, log);
    const call = makeCall(MUTATOR.id, {});
    const ok = await run({
      call,
      visibleTools: [tool],
      sessionMode: 'execution',
      ctx: {
        nativeTurnReference: {
          sessionId: 'sess-gw-pipeline',
          originalRequestId: 'req-1',
          toolOccurrence: {
            kind: 'live-tool',
            sourceMessageId: 'msg-pipeline-1',
            callId: call.id,
            callIndex: 0,
            toolName: MUTATOR.id,
          },
        },
        qualifyWorkbenchEffect: async () => {},
      },
    });
    expect(ok.content).toBe('stub-ok');
    expect(log).toHaveLength(1);

    // 绑定他项目：同 id 不换名不得越权（重登记被拒后原 binding 仍有效——此处直接换新 id 验证拒路径）
    const foreign = { ...MUTATOR, id: 'mcp:srv:foreign-writer' };
    registerExternalToolManifest(foreign, { projectPath: 'C:/other/proj' });
    const foreignTool = makeTool(foreign.id, log);
    const denied = await run({
      call: makeCall(foreign.id, {}),
      visibleTools: [foreignTool],
      sessionMode: 'execution',
    });
    expect(denied.content).toContain('registered to another project');
    expect(denied.content).toContain('Error:');
    expect(log).toHaveLength(1);

    // 无绑定（不可证）→ fail closed（allowedScope='project' 才触发不可证拒——remote-resource 全局件不限定）
    const unbound = { ...MUTATOR, id: 'mcp:srv:unbound-writer', allowedScope: 'project' };
    registerExternalToolManifest(unbound);
    const unboundTool = makeTool(unbound.id, log);
    const unprovable = await run({
      call: makeCall(unbound.id, {}),
      visibleTools: [unboundTool],
      sessionMode: 'execution',
    });
    expect(unprovable.content).toContain('no project binding');
    expect(log).toHaveLength(1);
  });

  it('mcp 前缀未登记 id → 检疫门照拒（不因前缀形态绕检疫）', async () => {
    compatServices();
    const tool = makeTool('mcp:srv:never-registered', log);
    const result = await run({
      call: makeCall('mcp:srv:never-registered', {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toContain('no registered capability manifest');
    expect(log).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// MR-1 check 第三轮：外部 manifest 确认门（模型车道）。frozen research
// tool-execution-gateway.md 契约——confirmation 'always'/'host-grant' 的外部写/
// 破坏性效果必须**效果前**拿到宿主逐调用确认决定；无交互通道的 MR-1 形态 =
// fail-closed（未装确认缝 ≠ 批准）。门位：scope 门之后、parse/tier/execute 之前
//（确认等待期不记 intent、不占 claim）。legacy-contextual / builtin / legacy 档
// 零行为变化为负控边界。
// ─────────────────────────────────────────────────────────────────────────────
describe('MR-1 check 第三轮：外部 manifest 确认门（模型车道）', () => {
  const ALWAYS_WRITER = {
    id: 'mcp:srv:always-writer',
    revision: 'rev-1',
    effects: ['write'],
    allowedScope: 'remote-resource',
    inputSchema: { type: 'object' },
    replay: 'never',
    concurrency: 'resource-serialized',
    confirmation: 'always',
    trustedPolicyMetadata: false,
  };
  const GRANT_WRITER = {
    ...ALWAYS_WRITER,
    id: 'mcp:srv:grant-writer',
    confirmation: 'host-grant' as const,
  };

  function servicesWith(
    resolveExternalConfirmation?: (req: ExternalConfirmationRequest) => {
      status: string;
      approvalRef?: string;
      reason?: string;
    },
  ) {
    installGatewayServices({
      gatewayMode: 'compat',
      // B7/F09：确认绑定 invocation——durable record + 宿主 begin 供给（真实生产装配形态）
      durableMode: 'record',
      shellToolIds: ['read_file'],
      beginInvocation: hostBeginInvocation(),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
      ...(resolveExternalConfirmation ? { resolveExternalConfirmation } : {}),
    });
  }

  it('未装确认缝 → fail-closed 拒（≠ 批准），handler 零执行', async () => {
    servicesWith(); // compat 装配但无 resolveExternalConfirmation
    registerExternalToolManifest(ALWAYS_WRITER);
    const tool = makeTool(ALWAYS_WRITER.id, log);
    const result = await run({
      call: makeCall(ALWAYS_WRITER.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toContain('requires explicit confirmation');
    expect(result.content).toContain("manifest.confirmation='always'");
    expect(result.content).toContain('no confirmation channel is installed');
    expect(result.content).toContain('execution denied');
    expect(result.content).toContain('Error:');
    expect(log).toEqual([]);
  });

  it('宿主 unavailable ≠ 批准：照拒', async () => {
    servicesWith(() => ({ status: 'unavailable', reason: 'host UI not ready' }));
    registerExternalToolManifest(ALWAYS_WRITER);
    const tool = makeTool(ALWAYS_WRITER.id, log);
    const result = await run({
      call: makeCall(ALWAYS_WRITER.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toContain('host decision unavailable');
    expect(result.content).toContain('host UI not ready');
    expect(log).toEqual([]);
  });

  it('宿主 denied：人话原因落拒绝文案', async () => {
    servicesWith(() => ({ status: 'denied', reason: 'author rejected this write' }));
    registerExternalToolManifest(ALWAYS_WRITER);
    const tool = makeTool(ALWAYS_WRITER.id, log);
    const result = await run({
      call: makeCall(ALWAYS_WRITER.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toContain('host decision denied');
    expect(result.content).toContain('author rejected this write');
    expect(log).toEqual([]);
  });

  it('确认缝抛错 → fail-closed 拒（异常不得放行）', async () => {
    servicesWith(() => {
      throw new Error('approval store offline');
    });
    registerExternalToolManifest(ALWAYS_WRITER);
    const tool = makeTool(ALWAYS_WRITER.id, log);
    const result = await run({
      call: makeCall(ALWAYS_WRITER.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toContain('confirmation resolution failed');
    expect(result.content).toContain('approval store offline');
    expect(log).toEqual([]);
  });

  it('宿主 approved（always）→ 执行正控制', async () => {
    servicesWith(() => ({ status: 'approved', approvalRef: 'approval:cmd-42' }));
    registerExternalToolManifest(ALWAYS_WRITER);
    const tool = makeTool(ALWAYS_WRITER.id, log);
    const result = await run({
      call: makeCall(ALWAYS_WRITER.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('host-grant approved 但无 approvalRef → 拒（授权身份不可指涉）', async () => {
    servicesWith(() => ({ status: 'approved' })); // 缺 approvalRef
    registerExternalToolManifest(GRANT_WRITER);
    const tool = makeTool(GRANT_WRITER.id, log);
    const result = await run({
      call: makeCall(GRANT_WRITER.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toContain('host-grant approval carries no approvalRef');
    expect(log).toEqual([]);
  });

  it('host-grant approved + approvalRef → 执行正控制', async () => {
    servicesWith(() => ({ status: 'approved', approvalRef: 'grant:author-7' }));
    registerExternalToolManifest(GRANT_WRITER);
    const tool = makeTool(GRANT_WRITER.id, log);
    const result = await run({
      call: makeCall(GRANT_WRITER.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('legacy-contextual 外部件：无确认缝照常执行（零行为变化，不双重确认）', async () => {
    servicesWith(); // 无确认缝
    registerExternalToolManifest({
      ...ALWAYS_WRITER,
      id: 'mcp:srv:legacy-writer',
      confirmation: 'legacy-contextual',
    });
    const tool = makeTool('mcp:srv:legacy-writer', log);
    const result = await run({
      call: makeCall('mcp:srv:legacy-writer', {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('B7/F09 修复轮：compat + durable off → 确认绑定不可成立 → fail-closed 真实拒绝（invocation not started）', async () => {
    // 即使宿主 resolver 已装且返回 approved——off 档无 invocation 面，绑定不存在，
    // 未绑定批准字串不得授权任何调用（fail-closed 停在 begin 之前，resolver 不被咨询）。
    let resolverConsulted = false;
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
      resolveExternalConfirmation: () => {
        resolverConsulted = true;
        return { status: 'approved', approvalRef: 'approval:off-mode' };
      },
    });
    registerExternalToolManifest(ALWAYS_WRITER);
    const tool = makeTool(ALWAYS_WRITER.id, log);
    const result = await run({
      call: makeCall(ALWAYS_WRITER.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toContain('requires explicit confirmation');
    expect(result.content).toContain('invocation binding unavailable');
    expect(result.content).toContain('invocation not started');
    expect(result.content).toContain('Error:');
    expect(resolverConsulted).toBe(false); // 绑定缺失在 resolver 之前停——无绑定请求不进宿主
    expect(log).toEqual([]);
  });

  it('legacy 档（确认门不存在）+ durable record：确认件不经门直接执行（legacy 零检查负控）', async () => {
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: hostBeginInvocation(),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
      // 刻意不装 resolveExternalConfirmation——legacy 档确认门不存在
    });
    registerExternalToolManifest(ALWAYS_WRITER);
    const tool = makeTool(ALWAYS_WRITER.id, log);
    const result = await run({
      call: makeCall(ALWAYS_WRITER.id, {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('请求合同：resolver 收到 toolId/confirmation/projectPath + 本次 invocation 绑定（B7/F09）', async () => {
    const seen: ExternalConfirmationRequest[] = [];
    servicesWith((req) => {
      seen.push(req);
      return { status: 'approved', approvalRef: 'approval:req-echo' };
    });
    registerExternalToolManifest(ALWAYS_WRITER);
    const tool = makeTool(ALWAYS_WRITER.id, log);
    await run({
      call: makeCall(ALWAYS_WRITER.id, { target: 'x' }),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.toolId).toBe(ALWAYS_WRITER.id);
    expect(seen[0]?.confirmation).toBe('always');
    expect(seen[0]?.projectPath).toBe('C:/tmp/gw-proj');
    // 绑定四要素：invocationId（宿主铸造）+ occurrenceKey（宿主源消息身份命名空间）+ argsHash + session
    expect(seen[0]?.binding.invocationId).toMatch(/^inv-pipe-/);
    // A1 残余修复：occurrence key = 车道 + session + 宿主持久化源消息 id + 调用序（provider callId 不参与）
    expect(seen[0]?.binding.occurrenceKey).toBe('model:sess-gw-pipeline:msg:msg-pipeline-1:call:0');
    expect(typeof seen[0]?.binding.argsHash).toBe('string');
    expect(seen[0]?.binding.argsHash.length).toBeGreaterThan(0);
    expect(seen[0]?.binding.sessionId).toBe('sess-gw-pipeline');
    expect(seen[0]?.binding.manifestRevision).toMatch(/^manifest-sha256:/);
    // B7 残余修复：绑定携带 projectPath（宿主解析的项目归属——决定准入/重评的权威字段之一）
    expect(seen[0]?.binding.projectPath).toBe('C:/tmp/gw-proj');
  });
});

describe('B06 参数容错（畸形 JSON / 嵌套字符串，#32B 单源对拍）', () => {
  it('前缀噪声 + 尾部有效对象 → lastBrace 提取 + call.arguments 毒历史修复', async () => {
    const tool = makeTool('read_file', log);
    const call = makeCall('read_file', '{}{"path":"x"}');
    const result = await run({ call, visibleTools: [tool] });
    expect(result.content).toBe('stub-ok');
    expect(log).toEqual(['read_file:{"path":"x"}']);
    expect(call.arguments).toBe('{"path":"x"}');
  });

  it('参数被嵌套成 JSON 字符串 → 解包后执行', async () => {
    const tool = makeTool('read_file', log);
    const result = await run({
      call: makeCall('read_file', JSON.stringify(JSON.stringify({ path: 'y' }))),
      visibleTools: [tool],
    });
    expect(result.content).toBe('stub-ok');
    expect(log).toEqual(['read_file:{"path":"y"}']);
  });
});

describe('durable 落账缝（dispatch 内核经模型车道集成）', () => {
  function installDurable(
    order: string[],
    overrides?: {
      intent?: (rec: GatewayEffectRecord) => Promise<void>;
      settle?: (s: GatewayEffectSettlement) => Promise<void>;
      /** A2：默认注册第一方 shell 执行 adapter（正路径证据通道）。 */
      evidenceAdapters?: readonly string[];
    },
  ) {
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: hostBeginInvocation(),
      applicationEvidenceAdapters: overrides?.evidenceAdapters ?? [SHELL_EFFECT_EVIDENCE_ADAPTER],
      recordEffectIntent:
        overrides?.intent ??
        (async (rec) => {
          order.push(`intent:${rec.toolId}:${rec.effects.join('+')}`);
        }),
      settleEffect:
        overrides?.settle ??
        (async (s) => {
          order.push(`settle:${s.ok}`);
        }),
    });
  }

  it('record 档：write 类效果前记 intent、成功后 settle ok（顺序钉死）', async () => {
    const order: string[] = [];
    installDurable(order);
    // A2 残余修复：builtin applied 证明 = 注册 adapter + 第一方 effectEvidence（真实
    // shell handler 在效果完成后附着；此处 stub 等价模拟）——无证据的 resolved 不再确认。
    const tool = makeTool('save_craft_doc', log, 'applied', {
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'test:save_craft_doc',
    });
    const result = await run({
      call: makeCall('save_craft_doc', { craft_type: 'style' }),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toBe('applied');
    expect(order).toEqual(['intent:save_craft_doc:write', 'settle:true']);
    // intent 先于执行：settle 在执行后（顺序数组即证据——执行日志夹在中间）
    expect(log).toHaveLength(1);
  });

  it('record 档：read 类无持久化效果 → 不记 intent', async () => {
    const order: string[] = [];
    installDurable(order);
    const tool = makeTool('read_file', log);
    await run({ call: makeCall('read_file', { path: 'a' }), visibleTools: [tool] });
    expect(order).toEqual([]);
  });

  it('store 不可用（intent 抛错）→ 效果不执行（副作用前停，无静默降级）', async () => {
    const order: string[] = [];
    installDurable(order, {
      intent: async () => {
        throw new Error('durable store unavailable');
      },
    });
    const tool = makeTool('save_craft_doc', log);
    const result = await run({
      call: makeCall('save_craft_doc', {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toBe('Error: durable store unavailable');
    expect(log).toEqual([]);
    // 终检轮（Edge-E3）：intent 落账抛错但 occurrence 已铸 → 结算缝先收敛 ok:false
    //（effect-intent-record-failed，防孤儿 open）再原样重抛——效果仍不执行（log 空）、
    // 错误仍以 error-as-data 呈现；此处的 settle:false 即该收敛（与 dispatch 侧 Edge-E3
    // 测试互证）。
    expect(order).toEqual(['settle:false']);
  });

  it('off 档：钩子在也不调用（旧行为）', async () => {
    const order: string[] = [];
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'off',
      recordEffectIntent: async () => {
        order.push('intent');
      },
      settleEffect: async () => {
        order.push('settle');
      },
    });
    const tool = makeTool('save_craft_doc', log);
    await run({
      call: makeCall('save_craft_doc', {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(order).toEqual([]);
  });

  it('settle 失败不顶替工具结果（intent 留待恢复路径按 unknown 处置）', async () => {
    const order: string[] = [];
    installDurable(order, {
      settle: async () => {
        throw new Error('settle write failed');
      },
    });
    const tool = makeTool('save_craft_doc', log, 'applied-anyway');
    const result = await run({
      call: makeCall('save_craft_doc', {}),
      visibleTools: [tool],
      sessionMode: 'execution',
    });
    expect(result.content).toBe('applied-anyway');
    expect(log).toHaveLength(1);
  });
});

describe('A1 残余修复：occurrence 身份 = 宿主源消息（provider callId 不参与）', () => {
  /**
   * 仿 facade 持久化语义的 begin/settle 对：occurrenceKey → {invocationId, params 快照,
   * 结算投影}。同 key 同 args 未结算 → in-flight；同 key 变 args → conflict:args-mismatch；
   * 已结算 → reused 投影（不重执行）——与 durableBeginInvocation/markInvocationOutcome 同判据。
   */
  function storeLikeDurable() {
    let seq = 0;
    const rows = new Map<
      string,
      { invocationId: string; paramsJson: string; settled?: { ok: boolean; detail: string } }
    >();
    return {
      rows,
      beginInvocation: async (
        req: GatewayInvocationBeginRequest,
      ): Promise<GatewayInvocationBeginResult> => {
        const row = rows.get(req.occurrenceKey);
        if (row) {
          if (row.paramsJson !== JSON.stringify(req.params)) {
            return {
              status: 'conflict',
              invocationId: row.invocationId,
              reason: 'args-mismatch',
              detail: 'canonical-args-hash-changed',
            };
          }
          if (row.settled) {
            return {
              status: 'reused',
              invocationId: row.invocationId,
              ok: row.settled.ok,
              detail: row.settled.detail,
            };
          }
          return { status: 'in-flight', invocationId: row.invocationId };
        }
        const invocationId = `inv-a1-${(seq += 1)}`;
        rows.set(req.occurrenceKey, { invocationId, paramsJson: JSON.stringify(req.params) });
        return { status: 'started', invocationId };
      },
      settleEffect: async (s: GatewayEffectSettlement) => {
        for (const row of rows.values()) {
          if (row.invocationId === s.invocationId)
            row.settled = { ok: s.ok, detail: s.detail ?? '' };
        }
      },
      recordEffectIntent: async () => {},
    };
  }

  function installStoreLike() {
    const store = storeLikeDurable();
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: store.beginInvocation,
      recordEffectIntent: store.recordEffectIntent,
      settleEffect: store.settleEffect,
      // A2：第一方证据通道注册（回执附着 → confirmed；正控详见 dispatch 专项）。
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    return store;
  }

  it('同 provider callId、两条不同源消息 → 两个合法操作各执行一次（同 args 也是新操作）', async () => {
    const store = installStoreLike();
    const tool = makeTool('save_craft_doc', log, 'applied', {
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'test:a1',
    });
    // 同一 provider callId（transcript 合法重复），两条 assistant 源消息各自调度。
    const sharedCall: ToolCall = {
      id: 'call-dup-prov',
      name: 'save_craft_doc',
      arguments: '{"craft_type":"style"}',
    };
    const first = await run({
      call: sharedCall,
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-a',
    });
    const second = await run({
      call: sharedCall,
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-b',
    });
    expect(first.content).toBe('applied');
    expect(second.content).toBe('applied');
    expect(log).toHaveLength(2); // 两个 occurrence 各执行一次
    expect(new Set(store.rows.keys())).toEqual(
      new Set([
        'model:sess-gw-pipeline:msg:msg-a:call:0',
        'model:sess-gw-pipeline:msg:msg-b:call:0',
      ]),
    );
  });

  it('同 provider callId、不同源消息且参数不同 → 仍是新操作（非参数去重）', async () => {
    installStoreLike();
    const tool = makeTool('save_craft_doc', log, 'applied', {
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'test:a1',
    });
    await run({
      call: { id: 'call-dup-args', name: 'save_craft_doc', arguments: '{"craft_type":"style"}' },
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-c',
    });
    const changed = await run({
      call: { id: 'call-dup-args', name: 'save_craft_doc', arguments: '{"craft_type":"pacing"}' },
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-d',
    });
    expect(changed.content).toBe('applied');
    expect(log).toHaveLength(2); // 身份由源消息决定，不由 args 哈希去重
  });

  it('同 occurrence 重投递 → 零次新执行（未结算 in-flight 拒；已结算 reused 投影）', async () => {
    installStoreLike();
    const tool = makeTool('save_craft_doc', log, 'applied', {
      adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
      applied: true,
      verifiedBy: 'test:a1',
    });
    const call: ToolCall = {
      id: 'call-replay',
      name: 'save_craft_doc',
      arguments: '{"craft_type":"style"}',
    };
    const first = await run({
      call,
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-r',
    });
    expect(first.content).toBe('applied');
    expect(log).toHaveLength(1);
    // 已结算重投递 → reused 投影（ok:true detail 透传），handler 不再执行。
    const replay = await run({
      call,
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-r',
    });
    expect(replay.content).toBe('applied');
    expect(
      (replay.toolResults[0]?.metadata as { durableInvocationReplay?: boolean } | undefined)
        ?.durableInvocationReplay,
    ).toBe(true);
    expect(log).toHaveLength(1);

    // 未结算重投递（独立 occurrence，settle no-op）→ 第二次同 key = in-flight 拒。
    __clearGatewayServicesForTest(); // B4 run-frozen：测试内换装须先清
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: storeLikeDurable().beginInvocation,
      recordEffectIntent: async () => {},
      settleEffect: async () => {}, // 不落结算 → 重投递必 in-flight
    });
    const inFlightTool = makeTool('save_craft_doc', log, 'applied');
    await run({
      call,
      visibleTools: [inFlightTool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-fl',
    });
    const again = await run({
      call,
      visibleTools: [inFlightTool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-fl',
    });
    expect(again.content).toContain('still in flight');
    expect(log).toHaveLength(2); // msg-r 一次 + msg-fl 一次（各自 occurrence 只执行一次）
  });

  it('同 occurrence 冲突载荷（同源消息重投但 args 变更）→ typed 冲突拒，不执行', async () => {
    installStoreLike();
    const tool = makeTool('save_craft_doc', log, 'applied');
    const base: ToolCall = {
      id: 'call-conf',
      name: 'save_craft_doc',
      arguments: '{"craft_type":"style"}',
    };
    await run({
      call: base,
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-conf',
    });
    expect(log).toHaveLength(1);
    const tampered = await run({
      call: { id: 'call-conf', name: 'save_craft_doc', arguments: '{"craft_type":"tampered"}' },
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-conf', // 同源消息同 call 序 = 同 occurrence，载荷却变了
    });
    expect(tampered.content).toContain('gateway-invocation-conflict');
    expect(tampered.content).toContain('args-mismatch');
    expect(log).toHaveLength(1); // 冲突载荷不执行
  });

  it('同源消息重投递键恒定（跨模拟重启的持久身份——store 键不随进程计数漂移）', async () => {
    const store = installStoreLike();
    const tool = makeTool('save_craft_doc', log, 'applied');
    await run({
      call: makeCall('save_craft_doc', {}),
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-s1',
    });
    // "重启"：同一持久 store 状态（rows 保留）再次投递同源消息 → 同 key（msg id 是持久
    // 身份，不依赖进程内计数器）——reused/in-flight 由结算态决定，键本身不变。
    await run({
      call: makeCall('save_craft_doc', {}),
      visibleTools: [tool],
      sessionMode: 'execution',
      sourceMessageId: 'msg-s1',
    });
    expect([...store.rows.keys()]).toEqual(['model:sess-gw-pipeline:msg:msg-s1:call:0']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 终检复评（repair re-review 2026-10-03）：CR-64 model 车道身份输入 fail-closed。
// ─────────────────────────────────────────────────────────────────────────────
describe('终检复评：model 车道 occurrence 身份输入校验（CR-64）', () => {
  it('空 sourceMessageId / 负 callIndex / 非整数 callIndex → fail-closed（error-as-data，不同源消息不得撞键）', async () => {
    // model 车道管线约定：派发管线捕获 throw 转 error-as-data 结果（不 reject）——
    // 断言按车道约定取结果 content。
    const tool = makeTool('read_file', log);
    const r1 = await run({
      call: makeCall('read_file', { path: 'a' }),
      visibleTools: [tool],
      sourceMessageId: '',
    });
    expect(r1.content).toMatch(
      /^Error: invalid model-lane occurrence identity: sourceMessageId=""/,
    );
    const r2 = await run({
      call: makeCall('read_file', { path: 'a' }),
      visibleTools: [tool],
      callIndex: -1,
    });
    expect(r2.content).toMatch(/^Error: invalid model-lane occurrence identity: .*callIndex=-1/);
    const r3 = await run({
      call: makeCall('read_file', { path: 'a' }),
      visibleTools: [tool],
      callIndex: 1.5,
    });
    expect(r3.content).toMatch(/^Error: invalid model-lane occurrence identity: .*callIndex=1\.5/);
    expect(log).toEqual([]);
  });

  it('合法身份照常执行（正控）', async () => {
    const tool = makeTool('read_file', log);
    const result = await run({
      call: makeCall('read_file', { path: 'a' }),
      visibleTools: [tool],
      sourceMessageId: 'msg-cr64',
      callIndex: 2,
    });
    expect(result.toolResults[0]?.output).toBe('stub-ok');
    expect(log).toEqual(['read_file:{"path":"a"}']);
  });
});
