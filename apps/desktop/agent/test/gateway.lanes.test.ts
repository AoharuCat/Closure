import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { nativeReadContextSchema, type NativeReadContext } from '@closure/shared-contracts';
import {
  executeChainToolCall,
  executeVmToolCall,
  __clearLaneSequencesForTest,
  __resetLaneProcessBootIdForTest,
} from '../src/gateway/lanes';
import {
  runWithNativeChapterOperation,
  type NativeChapterOperation,
} from '../src/nodes/native-chapter-operation';
import { runWithChainNodeScope } from '../src/runtime/chainNodeScope';
import {
  setDurableRunBridge,
  __clearDurableRunBridgeForTest,
} from '../src/runtime/durableRunBridge';
import {
  __clearExternalManifestsForTest,
  registerExternalToolManifest,
} from '../src/gateway/manifests';
import { __clearGatewayServicesForTest, installGatewayServices } from '../src/gateway/seam';
import { registry } from '../src/tool/registry';
import type {
  GatewayEffectRecord,
  GatewayEffectSettlement,
  GatewayInvocationBeginRequest,
  GatewayInvocationBeginResult,
} from '../src/gateway/seam';
import type { ToolContext, ToolDefinition } from '../src/types';
import { SHELL_EFFECT_EVIDENCE_ADAPTER, type ToolEffectEvidence } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// MR-1 S2 策略对拍（B07/B09 + AC-02）——程序化两条窄车道：
// - executeVmToolCall（skill workflowExecutor 'tool' step）：补齐既有缺口——
//   assertToolAllowed（session mode + activeSkill 取严）+ 检疫 + autoApply 档位
//   强制（suggest 档 VM diff 步 autoApply=true 此前直穿 = AC-01 真缺口修复面）。
// - executeChainToolCall（agent-loop 模型循环 / arc-emergence / write-chapter
//   程序化写）：宿主已授权（toolIds 只读集 / 已批准链阶段 grant）——不加
//   session-mode 门、不加模型 selfReview（B07），但检疫 + origin 审计 + durable
//   落账统一生效。
// 方法论 A/C/B 门是模型起源语义——本文件同时钉「程序化 lane 不套用」的边界
//（B09：VM confirm 步骤与 ask_author 是分立业务）。
// ─────────────────────────────────────────────────────────────────────────────

function makeCtx(): ToolContext {
  return {
    sessionId: 'sess-gw-lanes',
    projectPath: 'C:/tmp/gw-proj',
    abort: new AbortController().signal,
  };
}

/** A2 正路径证据（注册 adapter + 第一方附着——等价 shell handler 效果完成后回执）。 */
const STUB_EVIDENCE: ToolEffectEvidence = {
  adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
  applied: true,
  verifiedBy: 'test:lanes',
};

function makeTool(id: string, log: string[], evidence?: ToolEffectEvidence): ToolDefinition {
  return {
    id,
    description: `stub ${id}`,
    parameters: z.object({}).passthrough(),
    execute: async (params: any) => {
      log.push(`${id}:${JSON.stringify(params)}`);
      return evidence
        ? { title: id, output: 'stub-ok', effectEvidence: evidence }
        : { title: id, output: 'stub-ok' };
    },
  };
}

let log: string[];
beforeEach(() => {
  log = [];
  registry.__clearForTest();
});
afterEach(() => {
  registry.__clearForTest();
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
    const invocationId = `inv-lane-${(seq += 1)}`;
    minted.set(req.occurrenceKey, invocationId);
    return { status: 'started', invocationId };
  };
  return fn;
}

/** durable 落账三件套（begin + intent + settle 记录数组）。 */
function durableRecordHooks() {
  const intents: GatewayEffectRecord[] = [];
  const settlements: GatewayEffectSettlement[] = [];
  return {
    intents,
    settlements,
    beginInvocation: hostBeginInvocation(),
    recordEffectIntent: async (rec: GatewayEffectRecord) => {
      intents.push(rec);
    },
    settleEffect: async (s: GatewayEffectSettlement) => {
      settlements.push(s);
    },
  };
}

describe('executeVmToolCall（VM tool step 窄门）', () => {
  it('readonly：write 类拒（此前 VM 车道无此门 = AC-01 缺口修复面）', async () => {
    registry.register(makeTool('creative_brief_update', log));
    await expect(
      executeVmToolCall({
        toolName: 'creative_brief_update',
        params: {},
        ctx: makeCtx(),
        sessionMode: 'readonly',
        activeSkill: {},
      }),
    ).rejects.toThrow(/requires an authorized execution scope/);
    expect(log).toEqual([]);
  });

  it('skill 白名单外拒（B02 白名单语义同源）', async () => {
    registry.register(makeTool('creative_brief_update', log));
    await expect(
      executeVmToolCall({
        toolName: 'creative_brief_update',
        params: {},
        ctx: makeCtx(),
        sessionMode: 'execution',
        activeSkill: { allowedTools: ['scene_graph_update'] },
      }),
    ).rejects.toThrow(/not allowed by active skill/);
  });

  it('suggest 档：无 execution 作用域时 diff 步拒绝执行', async () => {
    registry.register(makeTool('outline_update', log));
    await expect(
      executeVmToolCall({
        toolName: 'outline_update',
        params: { autoApply: true, keep: 2 },
        ctx: makeCtx(),
        sessionMode: 'suggest',
        activeSkill: {},
      }),
    ).rejects.toThrow(/requires an authorized execution scope/);
    expect(log).toEqual([]);
  });

  it('execution 档：autoApply 归一为 true 放行', async () => {
    registry.register(makeTool('outline_update', log));
    await executeVmToolCall({
      toolName: 'outline_update',
      params: { autoApply: true },
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {},
    });
    expect(log).toEqual(['outline_update:{"autoApply":true}']);
  });

  it('方法论 A/C/B 门不套用于程序化 lane（B09 边界钉死：即使 activeSkill 是方法论 + 已答 0 问）', async () => {
    registry.register(makeTool('creative_brief_update', log));
    const result = await executeVmToolCall({
      toolName: 'creative_brief_update',
      params: {},
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {
        kind: 'methodology',
        produces: 'scene-design',
        allowedTools: ['creative_brief_update'],
      },
    });
    expect(result.output).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });

  it('legacy：registry 未注册 → not found（旧通道语义）', async () => {
    await expect(
      executeVmToolCall({
        toolName: 'vm_absent_tool',
        params: {},
        ctx: makeCtx(),
        sessionMode: 'suggest',
        activeSkill: {},
      }),
    ).rejects.toThrow(/not found/);
  });

  it('compat：shellToolIds 集外未知 id → 检疫先于 not-found（AC-02 车道一致性）', async () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    await expect(
      executeVmToolCall({
        toolName: 'vm_ghost_tool',
        params: {},
        ctx: makeCtx(),
        sessionMode: 'suggest',
        activeSkill: {},
      }),
    ).rejects.toThrow(/no registered capability manifest/);
  });

  it('durable record：origin=skill-step 记账（A1/A8 宿主铸造 invocation 先于 intent）', async () => {
    const hooks = durableRecordHooks();
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: hooks.beginInvocation,
      // A2：注册第一方 adapter——builtin applied 证明走 effectEvidence，无证据不确认。
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
      recordEffectIntent: hooks.recordEffectIntent,
      settleEffect: hooks.settleEffect,
    });
    registry.register(makeTool('save_craft_doc', log, STUB_EVIDENCE));
    await executeVmToolCall({
      toolName: 'save_craft_doc',
      params: { craft_type: 'style' },
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {},
    });
    expect(hooks.intents).toHaveLength(1);
    expect(hooks.intents[0]).toMatchObject({
      toolId: 'save_craft_doc',
      origin: 'skill-step',
      effects: ['write'],
      invocationId: 'inv-lane-1',
    });
    expect(hooks.settlements).toHaveLength(1);
    expect(hooks.settlements[0]?.invocationId).toBe('inv-lane-1');
    expect(hooks.settlements[0]?.ok).toBe(true);
  });
});

describe('executeChainToolCall（链车道窄门）', () => {
  it('B07：已授权链程序化 autoApply 直落——无档位强制、无模型 selfReview 门', async () => {
    const tool = makeTool('scene_graph_update', log);
    const result = await executeChainToolCall({
      tool,
      toolId: 'scene_graph_update',
      params: { autoApply: true },
      ctx: makeCtx(),
    });
    expect(result.output).toBe('stub-ok');
    expect(log).toEqual(['scene_graph_update:{"autoApply":true}']);
  });

  it('compat：已解析工具但 toolId 漂移出已知集 → 检疫拦（shell 注册表漂移防御）', async () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    const tool = makeTool('chain_ghost_tool', log);
    await expect(
      executeChainToolCall({ tool, toolId: 'chain_ghost_tool', params: {}, ctx: makeCtx() }),
    ).rejects.toThrow(/no registered capability manifest/);
    expect(log).toEqual([]);
  });

  it('durable record：origin=workflow-node + grant 随 intent 记账（B07 授权来源审计）', async () => {
    const hooks = durableRecordHooks();
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: hooks.beginInvocation,
      // A2：注册第一方 adapter（同 skill-step 档测试）。
      applicationEvidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
      recordEffectIntent: hooks.recordEffectIntent,
      settleEffect: hooks.settleEffect,
    });
    const tool = makeTool('arc_ledger_update', log, STUB_EVIDENCE);
    await executeChainToolCall({
      tool,
      toolId: 'arc_ledger_update',
      params: { autoApply: true, add_beat: {} },
      ctx: makeCtx(),
      grant: { workflowId: 'wf-chain-1', stage: 'arc-emergence' },
    });
    expect(hooks.intents).toHaveLength(1);
    expect(hooks.intents[0]).toMatchObject({
      toolId: 'arc_ledger_update',
      origin: 'workflow-node',
      effects: ['write'],
      grant: { workflowId: 'wf-chain-1', stage: 'arc-emergence' },
    });
    expect(hooks.settlements[0]?.ok).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AC-02 follow-up（第三轮）：外部 manifest 可信分类 + scope 门在程序化两条窄车道的
// 消费。缺口背景：classifyTool 对未知 mcp:* 缺省 read——已登记 write/destructive
// manifest 此前可穿 VM 车道 session-mode 门；登记 binding 的项目 scope 此前无门。
// 模型车道（pipeline.ts scope 门 + classifyTool hook）与登记/scope 单源判据已分别
// 在 gateway.pipeline.test.ts / gateway.manifests.test.ts 钉过——本段钉车道级贯通。
// ─────────────────────────────────────────────────────────────────────────────
describe('AC-02 follow-up：executeVmToolCall 外部 manifest 门', () => {
  // 确认门正控制（B7/F09 修复轮）：宿主确认绑定 invocation——正向执行用例跑在
  // 「durable record + 宿主 beginInvocation + 已批准 + approvalRef」供给下；确认门
  // 拒/批准形态由模型车道专项 describe + 本组末尾 VM 车道贯通用例钉。
  function compat() {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      shellToolIds: ['read_file'],
      beginInvocation: hostBeginInvocation(),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
      resolveExternalConfirmation: () => ({ status: 'approved', approvalRef: 'approval:vm-dim' }),
    });
  }

  function externalManifest(overrides: Record<string, unknown>) {
    return {
      id: 'mcp:srv:mutator',
      revision: 'rev-1',
      effects: ['write'],
      allowedScope: 'remote-resource',
      inputSchema: { type: 'object' },
      replay: 'never',
      concurrency: 'resource-serialized',
      confirmation: 'host-grant',
      trustedPolicyMetadata: false,
      ...overrides,
    };
  }

  it('已登记外部 write manifest → readonly 拒（可信分类经 VM 车道 session-mode 门，零 handler 执行）', async () => {
    compat();
    registerExternalToolManifest(externalManifest({}));
    registry.register(makeTool('mcp:srv:mutator', log));
    await expect(
      executeVmToolCall({
        toolName: 'mcp:srv:mutator',
        params: {},
        ctx: makeCtx(),
        sessionMode: 'readonly',
        activeSkill: {},
      }),
    ).rejects.toThrow(/requires an authorized execution scope/);
    expect(log).toEqual([]);
  });

  it('已登记外部 destructive manifest → suggest 拒（最严效果 → dangerous → requires execution scope）', async () => {
    compat();
    registerExternalToolManifest(externalManifest({ effects: ['read', 'destructive'] }));
    registry.register(makeTool('mcp:srv:mutator', log));
    await expect(
      executeVmToolCall({
        toolName: 'mcp:srv:mutator',
        params: {},
        ctx: makeCtx(),
        sessionMode: 'suggest',
        activeSkill: {},
      }),
    ).rejects.toThrow(/requires an authorized execution scope/);
    expect(log).toEqual([]);
  });

  it('execution 档已登记外部 write → 放行执行（正向对照：合法授权的外部件照常可用）', async () => {
    compat();
    registerExternalToolManifest(externalManifest({}));
    registry.register(makeTool('mcp:srv:mutator', log));
    const result = await executeVmToolCall({
      toolName: 'mcp:srv:mutator',
      params: { q: 'ok' },
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {},
    });
    expect(result.output).toBe('stub-ok');
    expect(log).toEqual(['mcp:srv:mutator:{"q":"ok"}']);
  });

  it('登记 binding 绑定他项目 → VM 车道 scope 门拒（跨项目执行不可外溢）', async () => {
    compat();
    registerExternalToolManifest(externalManifest({}), { projectPath: 'C:/other/proj' });
    registry.register(makeTool('mcp:srv:mutator', log));
    await expect(
      executeVmToolCall({
        toolName: 'mcp:srv:mutator',
        params: {},
        ctx: makeCtx(), // projectPath = C:/tmp/gw-proj ≠ C:/other/proj
        sessionMode: 'execution',
        activeSkill: {},
      }),
    ).rejects.toThrow(/registered to another project/);
    expect(log).toEqual([]);
  });

  it('skill 白名单收紧对外部件同样生效（祖先/skill 约束取严不含新外部名豁免）', async () => {
    compat();
    registerExternalToolManifest(
      externalManifest({
        effects: ['network-read'],
        replay: 'safe-read',
        concurrency: 'read-parallel',
      }),
    );
    registry.register(makeTool('mcp:srv:mutator', log));
    await expect(
      executeVmToolCall({
        toolName: 'mcp:srv:mutator',
        params: {},
        ctx: makeCtx(),
        sessionMode: 'execution',
        activeSkill: { allowedTools: ['scene_graph_update'] },
      }),
    ).rejects.toThrow(/not allowed by active skill/);
    expect(log).toEqual([]);
  });

  it('确认门贯通（VM 车道）：未装确认缝 → fail-closed 拒，零 handler 执行', async () => {
    // compat 装配但无 resolveExternalConfirmation——VM 车道与模型车道同一单源判据
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    registerExternalToolManifest(externalManifest({}));
    registry.register(makeTool('mcp:srv:mutator', log));
    await expect(
      executeVmToolCall({
        toolName: 'mcp:srv:mutator',
        params: {},
        ctx: makeCtx(),
        sessionMode: 'execution',
        activeSkill: {},
      }),
    ).rejects.toThrow(/requires explicit confirmation/);
    expect(log).toEqual([]);
  });
});

describe('AC-02 follow-up：executeChainToolCall 外部 manifest scope 门', () => {
  function compat() {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
  }

  function externalManifest(overrides: Record<string, unknown>) {
    return {
      id: 'mcp:srv:ledger-writer',
      revision: 'rev-1',
      effects: ['write'],
      allowedScope: 'remote-resource',
      inputSchema: { type: 'object' },
      replay: 'never',
      concurrency: 'resource-serialized',
      confirmation: 'host-grant',
      trustedPolicyMetadata: false,
      ...overrides,
    };
  }

  it('链车道不加 session-mode 门（B07 宿主预授权）但登记 binding 他项目 → scope 门拒', async () => {
    compat();
    registerExternalToolManifest(externalManifest({}), { projectPath: 'C:/other/proj' });
    const tool = makeTool('mcp:srv:ledger-writer', log);
    await expect(
      executeChainToolCall({ tool, toolId: 'mcp:srv:ledger-writer', params: {}, ctx: makeCtx() }),
    ).rejects.toThrow(/registered to another project/);
    expect(log).toEqual([]);
  });

  it('allowedScope=project 但登记无 binding（不可证）→ 链车道同样 fail-closed 拒', async () => {
    compat();
    registerExternalToolManifest(externalManifest({ allowedScope: 'project' }));
    const tool = makeTool('mcp:srv:ledger-writer', log);
    await expect(
      executeChainToolCall({ tool, toolId: 'mcp:srv:ledger-writer', params: {}, ctx: makeCtx() }),
    ).rejects.toThrow(/no project binding/);
    expect(log).toEqual([]);
  });

  it('全局登记外部件（无 binding）→ 链车道照常执行（正向对照，origin=workflow-node 记账）', async () => {
    registerExternalToolManifest(externalManifest({}));
    const hooks = durableRecordHooks();
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      shellToolIds: ['read_file'],
      beginInvocation: hooks.beginInvocation,
      // host-grant 外部件执行前提（B7/F09）：宿主已批准 + approvalRef（invocation 绑定后裁决）
      resolveExternalConfirmation: () => ({
        status: 'approved',
        approvalRef: 'approval:chain-dim',
      }),
      recordEffectIntent: hooks.recordEffectIntent,
      settleEffect: hooks.settleEffect,
    });
    const tool = makeTool('mcp:srv:ledger-writer', log);
    const result = await executeChainToolCall({
      tool,
      toolId: 'mcp:srv:ledger-writer',
      params: { v: 1 },
      ctx: makeCtx(),
    });
    expect(result.output).toBe('stub-ok');
    expect(log).toEqual(['mcp:srv:ledger-writer:{"v":1}']);
    expect(hooks.intents).toHaveLength(1);
    expect(hooks.intents[0]).toMatchObject({
      toolId: 'mcp:srv:ledger-writer',
      origin: 'workflow-node',
    });
    // A2：外部件无声明 outputSchema → 应用不可证明（unproven），receipt 仍留账
    expect(hooks.settlements[0]?.ok).toBe(false);
    expect(hooks.settlements[0]?.detail).toContain('unproven-external-effect');
  });

  it('确认门贯通（链车道）：未装确认缝 → fail-closed 拒，零 handler 执行', async () => {
    compat();
    registerExternalToolManifest(externalManifest({}));
    const tool = makeTool('mcp:srv:ledger-writer', log);
    await expect(
      executeChainToolCall({ tool, toolId: 'mcp:srv:ledger-writer', params: {}, ctx: makeCtx() }),
    ).rejects.toThrow(/requires explicit confirmation/);
    expect(log).toEqual([]);
  });

  it('legacy 基线（链车道）：未装配服务 → 确认门不存在，已登记外部件照常执行（零行为变化）', async () => {
    registerExternalToolManifest(externalManifest({}));
    const tool = makeTool('mcp:srv:ledger-writer', log);
    const result = await executeChainToolCall({
      tool,
      toolId: 'mcp:srv:ledger-writer',
      params: {},
      ctx: makeCtx(),
    });
    expect(result.output).toBe('stub-ok');
    expect(log).toHaveLength(1);
  });
});

describe('A1 残余修复：VM/chain occurrence key 的 boot 命名空间（跨进程不撞键）', () => {
  /** 记录 occurrenceKey 的 begin（started 恒铸新 id——键序列才是本 describe 的观察面）。 */
  function recordingBegin(seen: string[]) {
    let seq = 0;
    return async (req: GatewayInvocationBeginRequest): Promise<GatewayInvocationBeginResult> => {
      seen.push(req.occurrenceKey);
      seq += 1;
      return { status: 'started', invocationId: `inv-boot-${seq}` };
    };
  }

  function installWithBoot(bootId: string | undefined, seen: string[]) {
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      ...(bootId !== undefined ? { occurrenceBootId: bootId } : {}),
      beginInvocation: recordingBegin(seen),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
    });
  }

  it('boot id 进 key：同 boot 顺序单增；新 boot（新进程/重装）+ 计数器归零 → 键不与旧进程碰撞', async () => {
    __clearLaneSequencesForTest();
    const bootA: string[] = [];
    installWithBoot('boot-a', bootA);
    registry.register(makeTool('save_craft_doc', log, STUB_EVIDENCE));
    await executeVmToolCall({
      toolName: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {},
    });
    await executeVmToolCall({
      toolName: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {},
    });
    expect(bootA).toEqual(['vm:boot:boot-a:sess-gw-lanes:1', 'vm:boot:boot-a:sess-gw-lanes:2']);

    // 模拟新进程：计数器归零 + 新 boot id → 键空间隔离（seq 重用不撞旧进程的 occurrence）。
    __clearLaneSequencesForTest();
    __clearGatewayServicesForTest();
    const bootB: string[] = [];
    installWithBoot('boot-b', bootB);
    await executeVmToolCall({
      toolName: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {},
    });
    expect(bootB).toEqual(['vm:boot:boot-b:sess-gw-lanes:1']);
    expect(new Set([...bootA, ...bootB]).size).toBe(3); // 无键碰撞
  });

  it('chain 车道同 boot 语义（chain:boot:… 命名空间，与 vm 车道独立计数）', async () => {
    __clearLaneSequencesForTest();
    const seen: string[] = [];
    installWithBoot('boot-c', seen);
    // diff 家族：有效 autoApply=true 才有持久化效果面（durable 记账才发生）。
    const tool = makeTool('arc_ledger_update', log, STUB_EVIDENCE);
    await executeChainToolCall({
      tool,
      toolId: 'arc_ledger_update',
      params: { autoApply: true },
      ctx: makeCtx(),
    });
    await executeChainToolCall({
      tool,
      toolId: 'arc_ledger_update',
      params: { autoApply: true },
      ctx: makeCtx(),
    });
    expect(seen).toEqual([
      'chain:boot:boot-c:sess-gw-lanes:1',
      'chain:boot:boot-c:sess-gw-lanes:2',
    ]);
  });

  it('装配 durable 面但缺配 occurrenceBootId → 不抛错正常执行（boot 段走 Edge-E8 进程兜底，键形由专项用例钉死）', async () => {
    __clearLaneSequencesForTest();
    __clearGatewayServicesForTest();
    // Edge-E8 后：services 在但 occurrenceBootId undefined → boot 段 = 进程级随机
    // `proc:<uuid>` 兜底（不再退化常数 'no-boot-id'——两进程同常数会共享键空间）。
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: recordingBegin([] as string[]),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
    });
    registry.register(makeTool('save_craft_doc', log, STUB_EVIDENCE));
    await executeVmToolCall({
      toolName: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {},
    });
    // 不抛错 + 正常执行即断言（键形细节由 boot-a/boot-b/Edge-E8 用例钉死）
    expect(log).toHaveLength(1);
  });

  it('终检轮（Edge-E8）：services 在但缺配 occurrenceBootId → proc: 随机 boot 兜底；进程内稳定单增、跨进程不撞键', async () => {
    // “进程 A”：缺配装配 → 兜底 boot 铸造一次，进程内稳定（两次调用同 boot 段、序号单增）。
    __clearLaneSequencesForTest();
    __resetLaneProcessBootIdForTest();
    __clearGatewayServicesForTest();
    const procA: string[] = [];
    installWithBoot(undefined, procA);
    registry.register(makeTool('save_craft_doc', log, STUB_EVIDENCE));
    await executeVmToolCall({
      toolName: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {},
    });
    await executeVmToolCall({
      toolName: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {},
    });
    expect(procA).toHaveLength(2);
    expect(procA[0]).toMatch(/^vm:boot:proc:[0-9a-f-]+:sess-gw-lanes:1$/);
    expect(procA[1]).toMatch(/^vm:boot:proc:[0-9a-f-]+:sess-gw-lanes:2$/);

    // “进程 B”：计数器归零 + 兜底 boot 重铸（模拟新进程模块态）→ boot 段必变，键不与
    // 进程 A 撞（修复前两“进程”同为 'no-boot-id' + seq:1 = 直接碰撞 → 伪复用/伪冲突）。
    __clearLaneSequencesForTest();
    __resetLaneProcessBootIdForTest();
    __clearGatewayServicesForTest();
    const procB: string[] = [];
    installWithBoot(undefined, procB);
    await executeVmToolCall({
      toolName: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      sessionMode: 'execution',
      activeSkill: {},
    });
    expect(procB[0]).toMatch(/^vm:boot:proc:[0-9a-f-]+:sess-gw-lanes:1$/);
    expect(procB[0]).not.toBe(procA[0]);
    expect(new Set([...procA, ...procB]).size).toBe(3); // 无键碰撞
  });
});

describe('A1 终检轮：链节点执行身份的 durable occurrence key 命名空间（chain:run:…）', () => {
  function recordingBegin(seen: string[]) {
    let seq = 0;
    return async (req: GatewayInvocationBeginRequest): Promise<GatewayInvocationBeginResult> => {
      seen.push(req.occurrenceKey);
      seq += 1;
      return { status: 'started', invocationId: `inv-chainrun-${seq}` };
    };
  }

  function installDurable(seen: string[]) {
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      occurrenceBootId: 'boot-chainrun',
      beginInvocation: recordingBegin(seen),
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
    });
  }

  /** 桩桥：attempt 可变（模拟 checkpoint settle 后的有意重入铸新 attempt）。 */
  function stubBridge(attemptRef: { attempt: number }) {
    setDurableRunBridge({
      mode: 'record',
      beginChainNodeExecution: async () => ({
        runId: 'run-x',
        nodeId: 'chain-node:n1',
        attempt: attemptRef.attempt,
      }),
      persistChainCheckpoint: async () => {},
      loadChainSnapshotForResume: async () => null,
      sealChainRun: async () => {},
      cancelChainRun: async () => {},
      bindChainEffectScope: async () => {},
      unbindChainEffectScope: () => {},
      sealDialogueRun: async () => {},
    });
  }

  afterEach(() => {
    __clearDurableRunBridgeForTest();
  });

  it('scope 内（bridge 身份）→ chain:run 命名空间：attempt 内 seq 单增；新 attempt 新键空间；scope 外 boot-lane 兜底', async () => {
    __clearLaneSequencesForTest();
    const attemptRef = { attempt: 1 };
    stubBridge(attemptRef);
    const seen: string[] = [];
    installDurable(seen);
    const tool = makeTool('arc_ledger_update', log, STUB_EVIDENCE);
    const ctx = makeCtx();

    // attempt 1 身份下两次调用：同前缀 seq 1→2（崩溃-重投递按同调用序重发即同 key）
    await runWithChainNodeScope(
      { projectPath: ctx.projectPath!, parentSessionId: 'chain-sess', chainNodeId: 'n1' },
      false,
      async () => {
        await executeChainToolCall({
          tool,
          toolId: 'arc_ledger_update',
          params: { autoApply: true },
          ctx,
        });
        await executeChainToolCall({
          tool,
          toolId: 'arc_ledger_update',
          params: { autoApply: true },
          ctx,
        });
      },
    );
    expect(seen).toEqual([
      'chain:run:run-x:node:chain-node:n1:attempt:1:1',
      'chain:run:run-x:node:chain-node:n1:attempt:1:2',
    ]);

    // checkpoint settle 后有意重入 → attempt 2 新键空间（seq 重新从 1 起——同 args 新操作 distinct）
    attemptRef.attempt = 2;
    await runWithChainNodeScope(
      { projectPath: ctx.projectPath!, parentSessionId: 'chain-sess', chainNodeId: 'n1' },
      true,
      async () => {
        await executeChainToolCall({
          tool,
          toolId: 'arc_ledger_update',
          params: { autoApply: true },
          ctx,
        });
      },
    );
    expect(seen[2]).toBe('chain:run:run-x:node:chain-node:n1:attempt:2:1');

    // scope 外（同进程同 boot）→ boot-lane 兜底命名空间（durable 身份键空间独立计数）
    await executeChainToolCall({
      tool,
      toolId: 'arc_ledger_update',
      params: { autoApply: true },
      ctx,
    });
    expect(seen[3]).toBe('chain:boot:boot-chainrun:sess-gw-lanes:1');
    expect(new Set(seen).size).toBe(4); // 四键互异（两 attempt 命名空间 + boot 兜底不串号）
  });

  it('bridge 未装 / 身份解析返回 null → boot-lane 兜底，不抛错不阻断执行（诚实边界）', async () => {
    __clearLaneSequencesForTest();
    __clearDurableRunBridgeForTest();
    const seen: string[] = [];
    installDurable(seen);
    const tool = makeTool('arc_ledger_update', log, STUB_EVIDENCE);
    const ctx = makeCtx();
    // 未装桥：scope 建立但 identity null
    await runWithChainNodeScope(
      { projectPath: ctx.projectPath!, parentSessionId: 'chain-sess', chainNodeId: 'n1' },
      false,
      async () => {
        await executeChainToolCall({
          tool,
          toolId: 'arc_ledger_update',
          params: { autoApply: true },
          ctx,
        });
      },
    );
    // 桥在但 beginChainNodeExecution 返回 null（off/未装 store 接棒不了）
    setDurableRunBridge({
      mode: 'record',
      beginChainNodeExecution: async () => null,
      persistChainCheckpoint: async () => {},
      loadChainSnapshotForResume: async () => null,
      sealChainRun: async () => {},
      cancelChainRun: async () => {},
      bindChainEffectScope: async () => {},
      unbindChainEffectScope: () => {},
      sealDialogueRun: async () => {},
    });
    await runWithChainNodeScope(
      { projectPath: ctx.projectPath!, parentSessionId: 'chain-sess', chainNodeId: 'n1' },
      false,
      async () => {
        await executeChainToolCall({
          tool,
          toolId: 'arc_ledger_update',
          params: { autoApply: true },
          ctx,
        });
      },
    );
    expect(seen).toEqual([
      'chain:boot:boot-chainrun:sess-gw-lanes:1',
      'chain:boot:boot-chainrun:sess-gw-lanes:2',
    ]);
    expect(log).toHaveLength(2); // 两路均真实执行（无 durable 身份即无 replay 宣称）
  });

  it('r4 复评（CR-89/Blind#16）：beginChainNodeExecution 抛错 → warn 降级 boot-lane，不阻断节点执行', async () => {
    __clearLaneSequencesForTest();
    setDurableRunBridge({
      mode: 'record',
      beginChainNodeExecution: async () => {
        throw new Error('bridge down');
      },
      persistChainCheckpoint: async () => {},
      loadChainSnapshotForResume: async () => null,
      sealChainRun: async () => {},
      cancelChainRun: async () => {},
      bindChainEffectScope: async () => {},
      unbindChainEffectScope: () => {},
      sealDialogueRun: async () => {},
    });
    const seen: string[] = [];
    installDurable(seen);
    const tool = makeTool('arc_ledger_update', log, STUB_EVIDENCE);
    const ctx = makeCtx();
    await runWithChainNodeScope(
      { projectPath: ctx.projectPath!, parentSessionId: 'chain-sess', chainNodeId: 'n1' },
      false,
      async () => {
        await executeChainToolCall({
          tool,
          toolId: 'arc_ledger_update',
          params: { autoApply: true },
          ctx,
        });
      },
    );
    expect(seen).toEqual(['chain:boot:boot-chainrun:sess-gw-lanes:1']);
    expect(log).toHaveLength(1); // 抛错降级不阻断执行（诚实边界：不宣称跨进程去重）
  });
});

describe('CR-wave-b-3：executeChainToolCall 权威冻结 readContext 与 nativeTurnReference 不可被调用方覆盖/放宽', () => {
  function makeReadContext(overrides?: {
    pov?: NativeReadContext['pov'];
    h?: NativeReadContext['h'];
    t?: NativeReadContext['t'];
    originalRequestId?: string;
    allowAdult?: boolean;
  }): NativeReadContext & { allowAdult?: boolean } {
    const orderedEpisodeIds = ['ep-1', 'ep-2', 'ep-3', 'ep-4', 'ep-5', 'ep-6'];
    const base = nativeReadContextSchema.parse({
      version: 1,
      workId: 'work-cr-b3',
      projectPath: 'C:/tmp/gw-proj',
      sessionId: 'sess-authoritative',
      originalRequestId: overrides?.originalRequestId ?? 'req-authoritative',
      target: { episodeId: 'ep-6', chapterId: 'ch-6', targetOrdinal: 5 },
      presentationOrder: {
        orderedEpisodeIds,
        witnessSha256: createHash('sha256').update(JSON.stringify(orderedEpisodeIds)).digest('hex'),
      },
      h: overrides?.h ?? { kind: 'chapter-bounded', targetOrdinal: 2, includeTargetPreEdit: false },
      t: overrides?.t ?? { kind: 'ordinal-bound', ceiling: 50 },
      pov: overrides?.pov ?? { kind: 'character', subjectId: 'char-a' },
      provenance: { source: 'native-question', questionEntryId: 'q1', answerEntryId: 'a1' },
      contextSha256: createHash('sha256').update('cr-b3-read-context').digest('hex'),
    });
    return overrides?.allowAdult !== undefined
      ? { ...base, allowAdult: overrides.allowAdult }
      : base;
  }

  it('禁止调用方 readContext（allowAdult/pov/h/t）与 nativeTurnReference 覆盖/放宽 chapterOperation 权威上下文', async () => {
    const authoritativeReadContext = makeReadContext({
      pov: { kind: 'character', subjectId: 'char-a' },
      h: { kind: 'chapter-bounded', targetOrdinal: 2, includeTargetPreEdit: false },
      t: { kind: 'ordinal-bound', ceiling: 50 },
      allowAdult: false,
    });
    const authoritativeTurnRef = {
      sessionId: 'sess-authoritative',
      originalRequestId: 'req-authoritative',
    };
    const op = {
      projectPath: 'C:/tmp/gw-proj',
      readToolContext: () => ({
        sessionId: 'sess-authoritative',
        projectPath: 'C:/tmp/gw-proj',
        abort: new AbortController().signal,
        readContext: authoritativeReadContext,
        nativeTurnReference: authoritativeTurnRef,
      }),
      runTool: async () => {
        throw new Error('read-only tool must not invoke runTool');
      },
    } as unknown as NativeChapterOperation;

    let observedCtx: ToolContext | undefined;
    const tool: ToolDefinition = {
      id: 'query_story',
      description: 'spy query_story',
      parameters: z.object({}).passthrough(),
      execute: async (_params, ctx) => {
        observedCtx = ctx;
        return { title: 'query_story', output: 'ok' };
      },
    };

    const widenedReadContext = makeReadContext({
      pov: { kind: 'author' },
      h: { kind: 'whole-book-author-plan' },
      t: { kind: 'ordinal-bound', ceiling: 999 },
      allowAdult: true,
    });
    const spoofedTurnRef = { sessionId: 'sess-spoof', originalRequestId: 'req-spoof' };

    await runWithNativeChapterOperation(op, () =>
      executeChainToolCall({
        tool,
        toolId: 'query_story',
        params: { q: 'test' },
        ctx: {
          ...makeCtx(),
          readContext: widenedReadContext,
          nativeTurnReference: spoofedTurnRef,
        },
      }),
    );

    expect(observedCtx?.readContext).toBe(authoritativeReadContext);
    expect((observedCtx?.readContext as { allowAdult?: boolean })?.allowAdult).toBe(false);
    expect(observedCtx?.nativeTurnReference).toBe(authoritativeTurnRef);
  });

  it('Fail-Closed：权威 readContext 未声明 allowAdult（undefined）时调用方不可升级为 allowAdult: true', async () => {
    const authoritativeReadContext = makeReadContext({
      pov: { kind: 'author' },
      h: { kind: 'chapter-bounded', targetOrdinal: 4, includeTargetPreEdit: false },
      t: { kind: 'ordinal-bound', ceiling: 100 },
    });
    const authoritativeTurnRef = {
      sessionId: 'sess-authoritative',
      originalRequestId: 'req-authoritative',
    };
    const op = {
      projectPath: 'C:/tmp/gw-proj',
      readToolContext: () => ({
        sessionId: 'sess-authoritative',
        projectPath: 'C:/tmp/gw-proj',
        abort: new AbortController().signal,
        readContext: authoritativeReadContext,
        nativeTurnReference: authoritativeTurnRef,
      }),
      runTool: async () => {
        throw new Error('read-only tool must not invoke runTool');
      },
    } as unknown as NativeChapterOperation;

    let observedCtx: ToolContext | undefined;
    const tool: ToolDefinition = {
      id: 'build_world_snapshot',
      description: 'spy build_world_snapshot',
      parameters: z.object({}).passthrough(),
      execute: async (_params, ctx) => {
        observedCtx = ctx;
        return { title: 'build_world_snapshot', output: 'ok' };
      },
    };

    await runWithNativeChapterOperation(op, () =>
      executeChainToolCall({
        tool,
        toolId: 'build_world_snapshot',
        params: {},
        ctx: {
          ...makeCtx(),
          readContext: { ...authoritativeReadContext, allowAdult: true } as NativeReadContext,
        },
      }),
    );

    expect(observedCtx?.readContext).toBe(authoritativeReadContext);
    expect((observedCtx?.readContext as { allowAdult?: boolean })?.allowAdult).not.toBe(true);
  });

  it('允许同操作内的严格单调收窄（author->character、高边界->低边界、allowAdult true->false），且 nativeTurnReference 仍以权威为准', async () => {
    const authoritativeReadContext = makeReadContext({
      pov: { kind: 'author' },
      h: { kind: 'chapter-bounded', targetOrdinal: 4, includeTargetPreEdit: false },
      t: { kind: 'ordinal-bound', ceiling: 100 },
      allowAdult: true,
    });
    const authoritativeTurnRef = {
      sessionId: 'sess-authoritative',
      originalRequestId: 'req-authoritative',
    };
    const op = {
      projectPath: 'C:/tmp/gw-proj',
      readToolContext: () => ({
        sessionId: 'sess-authoritative',
        projectPath: 'C:/tmp/gw-proj',
        abort: new AbortController().signal,
        readContext: authoritativeReadContext,
        nativeTurnReference: authoritativeTurnRef,
      }),
      runTool: async () => {
        throw new Error('read-only tool must not invoke runTool');
      },
    } as unknown as NativeChapterOperation;

    let observedCtx: ToolContext | undefined;
    const tool: ToolDefinition = {
      id: 'query_world_state',
      description: 'spy query_world_state',
      parameters: z.object({}).passthrough(),
      execute: async (_params, ctx) => {
        observedCtx = ctx;
        return { title: 'query_world_state', output: 'ok' };
      },
    };

    const narrowedReadContext = makeReadContext({
      pov: { kind: 'character', subjectId: 'char-a' },
      h: { kind: 'chapter-bounded', targetOrdinal: 2, includeTargetPreEdit: false },
      t: { kind: 'ordinal-bound', ceiling: 40 },
      allowAdult: false,
    });

    await runWithNativeChapterOperation(op, () =>
      executeChainToolCall({
        tool,
        toolId: 'query_world_state',
        params: {},
        ctx: {
          ...makeCtx(),
          readContext: narrowedReadContext,
          nativeTurnReference: { sessionId: 'spoof', originalRequestId: 'spoof' },
        },
      }),
    );

    expect(observedCtx?.readContext).toEqual(narrowedReadContext);
    expect((observedCtx?.readContext as { allowAdult?: boolean })?.allowAdult).toBe(false);
    expect(observedCtx?.nativeTurnReference).toBe(authoritativeTurnRef);
  });

  it('无 chapterOperation 时的普通只读透传不受影响', async () => {
    const callerReadContext = makeReadContext({ pov: { kind: 'reader' }, allowAdult: false });
    const callerTurnRef = { sessionId: 'sess-caller', originalRequestId: 'req-caller' };
    let observedCtx: ToolContext | undefined;
    const tool: ToolDefinition = {
      id: 'query_story',
      description: 'spy query_story',
      parameters: z.object({}).passthrough(),
      execute: async (_params, ctx) => {
        observedCtx = ctx;
        return { title: 'query_story', output: 'ok' };
      },
    };

    await executeChainToolCall({
      tool,
      toolId: 'query_story',
      params: {},
      ctx: {
        ...makeCtx(),
        readContext: callerReadContext,
        nativeTurnReference: callerTurnRef,
      },
    });

    expect(observedCtx?.readContext).toBe(callerReadContext);
    expect(observedCtx?.nativeTurnReference).toBe(callerTurnRef);
  });

  it('活跃 chapterOperation 下 diagnose_impacts 继承 authoritative readContext 与 nativeTurnReference', async () => {
    const authoritativeReadContext = makeReadContext({
      pov: { kind: 'author' },
      h: { kind: 'whole-book-author-plan' },
      t: { kind: 'unknown', reason: 'no-chapter-time' },
      allowAdult: false,
    });
    const authoritativeTurnRef = {
      sessionId: 'sess-authoritative',
      originalRequestId: 'req-authoritative',
    };
    const op = {
      projectPath: 'C:/tmp/gw-proj',
      readToolContext: () => ({
        sessionId: 'sess-authoritative',
        projectPath: 'C:/tmp/gw-proj',
        abort: new AbortController().signal,
        readContext: authoritativeReadContext,
        nativeTurnReference: authoritativeTurnRef,
      }),
      runTool: async () => {
        throw new Error('read-only tool must not invoke runTool');
      },
    } as unknown as NativeChapterOperation;

    let observedCtx: ToolContext | undefined;
    const tool: ToolDefinition = {
      id: 'diagnose_impacts',
      description: 'spy diagnose_impacts',
      parameters: z.object({}).passthrough(),
      execute: async (_params, ctx) => {
        observedCtx = ctx;
        return { title: 'diagnose_impacts', output: 'ok' };
      },
    };

    await runWithNativeChapterOperation(op, () =>
      executeChainToolCall({
        tool,
        toolId: 'diagnose_impacts',
        params: {},
        ctx: {
          ...makeCtx(),
          readContext: undefined,
          nativeTurnReference: undefined,
        },
      }),
    );

    expect(observedCtx?.readContext).toBe(authoritativeReadContext);
    expect(observedCtx?.nativeTurnReference).toBe(authoritativeTurnRef);
  });
});
