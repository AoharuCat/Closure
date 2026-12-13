import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  BUILTIN_ADAPTER_REVISION,
  GatewayInvocationConflictError,
  builtinToolDescriptor,
  computeBuiltinRevisionFingerprint,
  executeGrantedTool,
  prepareGatewayInvocation,
  resolvePersistingEffects,
  runExternalConfirmationGate,
} from '../src/gateway/dispatch';
import {
  registerExternalToolManifest,
  __clearExternalManifestsForTest,
} from '../src/gateway/manifests';
import {
  __clearGatewayServicesForTest,
  getGatewayRegistrationGeneration,
  installGatewayServices,
  resolveDurableRunsModeFromEnv,
  resolveGatewayModeFromEnv,
} from '../src/gateway/seam';
import type {
  GatewayEffectRecord,
  GatewayEffectSettlement,
  GatewayInvocationBeginRequest,
  GatewayInvocationBeginResult,
  GatewayShellServices,
} from '../src/gateway/seam';
import type { ToolContext, ToolDefinition } from '../src/types';
import { SHELL_EFFECT_EVIDENCE_ADAPTER } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// MR-1 S2（AC-04/AC-05 前置）：统一执行内核 executeGrantedTool——持久化效果面解析
//（resolvePersistingEffects）与 durable intent/settle 语义（intent 先于执行、
// intent 失败副作用前停、settle 失败不顶替结果、失败也结算保守 unknown 留账）。
// 修复轮（A1/A8/B4/B6/A4/A2/A6）：宿主铸造 invocationId、occurrence 冲突、run-frozen
// 装配、非法环境旗标 fail-closed、外部件应用证据单采信面、builtin 真指纹。
// ─────────────────────────────────────────────────────────────────────────────

function makeCtx(): ToolContext {
  return {
    sessionId: 'sess-gw-dispatch',
    projectPath: 'C:/tmp/gw-proj',
    abort: new AbortController().signal,
  };
}

function makeTool(
  id: string,
  impl?: (params: any) => Promise<{ title: string; output: string }>,
): ToolDefinition {
  return {
    id,
    description: `stub ${id}`,
    parameters: z.object({}).passthrough(),
    execute: impl ?? (async () => ({ title: id, output: 'stub-ok' })),
  };
}

/**
 * A1/A8 宿主 beginInvocation 模拟：occurrence 首见铸造 `inv-test-N`，同 occurrence
 * 重投递可按 decide 覆盖（reused/in-flight/conflict 用例），缺省 in-flight。
 */
function makeBeginInvocation(opts?: {
  decide?: (key: string) => GatewayInvocationBeginResult | undefined;
}) {
  const begins: GatewayInvocationBeginRequest[] = [];
  const minted = new Map<string, string>();
  let seq = 0;
  const fn = async (req: GatewayInvocationBeginRequest): Promise<GatewayInvocationBeginResult> => {
    begins.push(req);
    const override = opts?.decide?.(req.occurrenceKey);
    if (override) return override;
    const existing = minted.get(req.occurrenceKey);
    if (existing) return { status: 'in-flight', invocationId: existing };
    const invocationId = `inv-test-${(seq += 1)}`;
    minted.set(req.occurrenceKey, invocationId);
    return { status: 'started', invocationId };
  };
  return { fn, begins, minted };
}

function installDurableHooks(overrides?: {
  begin?: ReturnType<typeof makeBeginInvocation>['fn'];
  /** A2：宿主登记的受信 application-evidence adapter 清单（缺省空 = 全部保守 unknown）。 */
  evidenceAdapters?: readonly string[];
}): {
  intents: GatewayEffectRecord[];
  settlements: GatewayEffectSettlement[];
  begins: GatewayInvocationBeginRequest[];
} {
  const intents: GatewayEffectRecord[] = [];
  const settlements: GatewayEffectSettlement[] = [];
  const begin = makeBeginInvocation();
  installGatewayServices({
    gatewayMode: 'legacy',
    durableMode: 'record',
    beginInvocation: overrides?.begin ?? begin.fn,
    ...(overrides?.evidenceAdapters
      ? { applicationEvidenceAdapters: overrides.evidenceAdapters }
      : {}),
    recordEffectIntent: async (rec) => {
      intents.push(rec);
    },
    settleEffect: async (s) => {
      settlements.push(s);
    },
  });
  return { intents, settlements, begins: begin.begins };
}

afterEach(() => {
  __clearGatewayServicesForTest();
  __clearExternalManifestsForTest();
});

describe('resolvePersistingEffects（效果面单源）', () => {
  it('builtin 分类矩阵：write→write、dangerous→destructive、read→空', () => {
    expect(resolvePersistingEffects('save_craft_doc', {})).toEqual(['write']);
    expect(resolvePersistingEffects('git_commit', {})).toEqual(['destructive']);
    expect(resolvePersistingEffects('read_file', {})).toEqual([]);
  });

  it('diff 类按有效 autoApply：true→write、缺省/false→空（patch envelope 不落盘）', () => {
    expect(resolvePersistingEffects('outline_update', { autoApply: true })).toEqual(['write']);
    expect(resolvePersistingEffects('outline_update', { autoApply: false })).toEqual([]);
    expect(resolvePersistingEffects('outline_update', {})).toEqual([]);
  });

  it('外部工具按 manifest.effects 上界（read/network-read/orchestrate 除外）', () => {
    registerExternalToolManifest({
      id: 'mcp:srv:mutate',
      revision: 'rev-1',
      effects: ['read', 'write', 'network-read', 'external-mutation', 'orchestrate'],
      allowedScope: 'remote-resource',
      inputSchema: { type: 'object' },
      replay: 'idempotent-with-receipt',
      concurrency: 'resource-serialized',
      confirmation: 'always',
      trustedPolicyMetadata: false,
    });
    expect(resolvePersistingEffects('mcp:srv:mutate', {})).toEqual(['write', 'external-mutation']);
  });
});

describe('executeGrantedTool（durable intent/settle 内核语义）', () => {
  it('无服务（库形态/legacy off）→ 直接执行，无 durable 面（occurrenceKey 免铸）', async () => {
    const exec = vi.fn(async () => ({ title: 't', output: 'plain' }));
    const result = await executeGrantedTool({
      tool: makeTool('save_craft_doc', exec as never),
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-0',
    });
    expect(result.output).toBe('plain');
    expect(exec).toHaveBeenCalledTimes(1);
  });

  it('write 效果：宿主先 begin（A1/A8）→ intent 先于执行，成功后 settle ok:true（第一方 applied receipt）', async () => {
    // A2 残余修复：builtin confirmed 的唯一采信面 = 注册的第一方 adapter + handler 在
    // 真实效果点附着的 effectEvidence（等价 shell handler 行为）。
    const { intents, settlements, begins } = installDurableHooks({
      evidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    const order: string[] = [];
    const result = await executeGrantedTool({
      tool: makeTool('save_craft_doc', async () => {
        order.push('execute');
        return {
          title: 't',
          output: 'applied',
          effectEvidence: {
            adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
            applied: true,
            verifiedBy: 'test:save_craft_doc',
          },
        };
      }),
      toolId: 'save_craft_doc',
      params: { summary: 's' },
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:msg:m-1:call:0',
    });
    expect(result.output).toBe('applied');
    expect(order).toEqual(['execute']);
    // A1/A8：宿主 beginInvocation 先于一切（invocationId 由宿主铸造，intent/settle 引用同 ID）
    expect(begins).toHaveLength(1);
    expect(begins[0]).toMatchObject({
      occurrenceKey: 'model:sess-gw-dispatch:msg:m-1:call:0',
      toolId: 'save_craft_doc',
      origin: 'model',
      sessionId: 'sess-gw-dispatch',
      projectPath: 'C:/tmp/gw-proj',
      params: { summary: 's' },
      effects: ['write'],
      manifestRevision: expect.stringMatching(
        `^builtin-registry-sha256:[0-9a-f]{16}@${BUILTIN_ADAPTER_REVISION}$`,
      ),
    });
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      toolId: 'save_craft_doc',
      origin: 'model',
      sessionId: 'sess-gw-dispatch',
      params: { summary: 's' },
      effects: ['write'],
    });
    expect(typeof intents[0]?.invocationId).toBe('string');
    expect(intents[0]?.grant).toBeUndefined();
    expect(settlements).toEqual([
      expect.objectContaining({
        invocationId: intents[0]?.invocationId,
        ok: true,
        detail: 'applied',
      }),
    ]);
  });

  it('grant 透传进 intent（链阶段授权来源审计）', async () => {
    const { intents } = installDurableHooks();
    await executeGrantedTool({
      tool: makeTool('growth_curve_update'),
      toolId: 'growth_curve_update',
      params: { autoApply: true },
      ctx: makeCtx(),
      origin: 'workflow-node',
      grant: { workflowId: 'wf-1', stage: 'st-2' },
      occurrenceKey: 'chain:sess-gw-dispatch:1',
    });
    expect(intents[0]?.grant).toEqual({ workflowId: 'wf-1', stage: 'st-2' });
  });

  it('durable 效果面 + 未装 beginInvocation 缝 → 抛错停（fail-closed，不本地铸 ID）', async () => {
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
      // 刻意不装 beginInvocation
    });
    const exec = vi.fn(async () => ({ title: 't', output: 'should-not-run' }));
    await expect(
      executeGrantedTool({
        tool: makeTool('save_craft_doc', exec as never),
        toolId: 'save_craft_doc',
        params: {},
        ctx: makeCtx(),
        origin: 'model',
        occurrenceKey: 'model:sess-gw-dispatch:call-seamless',
      }),
    ).rejects.toThrow('gateway-invocation-seam-missing');
    expect(exec).not.toHaveBeenCalled();
  });

  it('intent 抛错 → 执行不发生、错误上抛（store 失败副作用前停）', async () => {
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: makeBeginInvocation().fn,
      recordEffectIntent: async () => {
        throw new Error('store unavailable');
      },
      settleEffect: async () => {
        throw new Error('settle must not run');
      },
    });
    const exec = vi.fn(async () => ({ title: 't', output: 'should-not-run' }));
    await expect(
      executeGrantedTool({
        tool: makeTool('save_craft_doc', exec as never),
        toolId: 'save_craft_doc',
        params: {},
        ctx: makeCtx(),
        origin: 'model',
        occurrenceKey: 'model:sess-gw-dispatch:call-2',
      }),
    ).rejects.toThrow('store unavailable');
    expect(exec).not.toHaveBeenCalled();
  });

  it('执行失败 → settle ok:false 后错误继续上抛（保守留账，不顶替失败事实）', async () => {
    const { intents, settlements } = installDurableHooks();
    await expect(
      executeGrantedTool({
        tool: makeTool('save_craft_doc', async () => {
          throw new Error('handler exploded');
        }),
        toolId: 'save_craft_doc',
        params: {},
        ctx: makeCtx(),
        origin: 'model',
        occurrenceKey: 'model:sess-gw-dispatch:call-3',
      }),
    ).rejects.toThrow('handler exploded');
    expect(intents).toHaveLength(1);
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toBe('handler exploded');
  });

  it('error-as-data（metadata.ok:false 惯例族）→ 结果正常返回 + settle ok:false（confirmed 需应用证据）', async () => {
    const { intents, settlements } = installDurableHooks();
    const result = await executeGrantedTool({
      // makeTool 的 impl 类型不含 metadata——本用例特意走内联 ToolDefinition 覆盖
      // bg-task/dispatch 族「失败作为 ToolResult 数据」的真实惯例形态。
      tool: {
        id: 'save_craft_doc',
        description: 'inline stub',
        parameters: z.object({}).passthrough(),
        execute: async () => ({ title: 't', output: 'task queued', metadata: { ok: false } }),
      },
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-4',
    });
    expect(result.output).toBe('task queued');
    expect((result.metadata as { ok?: unknown } | undefined)?.ok).toBe(false);
    expect(intents).toHaveLength(1);
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.ok).toBe(false);
    // A2 残余修复：metadata.ok===false 失败形态 → 结构化失败标记前缀（非散文化确认）。
    expect(settlements[0]?.detail).toBe('structured-content-reports-failure:task queued');
  });

  it("error-as-data（output 'Error: ' 前缀惯例族）→ 结果正常返回 + settle ok:false", async () => {
    const { settlements } = installDurableHooks();
    const result = await executeGrantedTool({
      tool: makeTool('save_craft_doc', async () => ({
        title: 't',
        output: 'Error: write failed mid-way',
      })),
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-5',
    });
    expect(result.output).toBe('Error: write failed mid-way');
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toBe('Error: write failed mid-way');
  });

  it('settle 抛错 → 不顶替工具结果（intent 留 dispatching 由恢复路径处置）', async () => {
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: makeBeginInvocation().fn,
      recordEffectIntent: async () => {},
      settleEffect: async () => {
        throw new Error('settle write failed');
      },
    });
    const result = await executeGrantedTool({
      tool: makeTool('save_craft_doc', async () => ({ title: 't', output: 'applied-anyway' })),
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-6',
    });
    expect(result.output).toBe('applied-anyway');
  });

  it('read 类效果面为空 → 不记 intent、不 begin（读操作零 durable 开销）', async () => {
    const { intents, begins } = installDurableHooks();
    await executeGrantedTool({
      tool: makeTool('read_file'),
      toolId: 'read_file',
      params: { path: 'a' },
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-7',
    });
    expect(intents).toEqual([]);
    expect(begins).toEqual([]);
  });

  // ── 终检轮自修复（Edge-E1/E2/E3）：begin 之后的每条出口都必须收敛 occurrence，
  // 否则孤儿 open 使该 occurrence 重投递被永久 in-flight 拒（修复前缺口）。 ──

  it('终检轮（Edge-E1）：确认门 begin 后拒绝 → settle ok:false（confirmation-denied:*）收敛，不留孤儿 open', async () => {
    const settlements: GatewayEffectSettlement[] = [];
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      beginInvocation: makeBeginInvocation().fn,
      recordEffectIntent: async () => {},
      settleEffect: async (s) => {
        settlements.push(s);
      },
      // 刻意不装 resolveExternalConfirmation——manifestConfirmationError 在 begin 之后拒
    });
    registerExternalToolManifest({
      id: 'mcp:srv:always-writer',
      revision: 'rev-e1',
      effects: ['write'],
      allowedScope: 'remote-resource',
      inputSchema: { type: 'object' },
      replay: 'never',
      concurrency: 'resource-serialized',
      confirmation: 'always',
      trustedPolicyMetadata: false,
    });
    const gate = await runExternalConfirmationGate({
      toolId: 'mcp:srv:always-writer',
      origin: 'model',
      ctx: makeCtx(),
      params: {},
      occurrenceKey: 'model:sess-gw-dispatch:msg:m-e1:call:0',
    });
    expect(gate.denied).toContain('no confirmation channel is installed');
    expect(gate.result).toBeUndefined(); // 拒绝走 denied 通道（error-as-data 由调用方包装）
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.invocationId).toBe('inv-test-1');
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toMatch(/^confirmation-denied:/);
  });

  it('终检轮（Edge-E2 单元形）：确认门已铸 invocation 但零 persisting effects → settle ok:true（no-persisting-effects）', async () => {
    const { intents, begins, settlements } = installDurableHooks();
    const result = await executeGrantedTool({
      tool: makeTool('read_file'),
      toolId: 'read_file',
      params: { path: 'a' },
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:msg:m-e2:call:0',
      begunInvocationId: 'inv-begun-by-gate',
    });
    expect(result.output).toBe('stub-ok');
    expect(intents).toEqual([]); // 零效果面不记 intent
    expect(begins).toEqual([]); // begunInvocationId 透传——内核不重复 begin
    expect(settlements).toEqual([
      expect.objectContaining({
        invocationId: 'inv-begun-by-gate',
        ok: true,
        detail: 'no-persisting-effects',
      }),
    ]);
  });

  it('终检轮（Edge-E2 集成形）：确认件零 persisting effects（effects=[read]）→ 门 begin + approved → 内核 no-persisting-effects 结算', async () => {
    const settlements: GatewayEffectSettlement[] = [];
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'record',
      beginInvocation: makeBeginInvocation().fn,
      recordEffectIntent: async () => {},
      settleEffect: async (s) => {
        settlements.push(s);
      },
      resolveExternalConfirmation: () => ({
        status: 'approved',
        approvalRef: 'approval:e2-integration',
      }),
    });
    registerExternalToolManifest({
      id: 'mcp:srv:always-reader',
      revision: 'rev-e2',
      effects: ['read'], // read 不进 persisting 面——但确认件仍被 begin
      allowedScope: 'remote-resource',
      inputSchema: { type: 'object' },
      replay: 'never',
      concurrency: 'resource-serialized',
      confirmation: 'always',
      trustedPolicyMetadata: false,
    });
    const gate = await runExternalConfirmationGate({
      toolId: 'mcp:srv:always-reader',
      origin: 'model',
      ctx: makeCtx(),
      params: {},
      occurrenceKey: 'model:sess-gw-dispatch:msg:m-e2i:call:0',
    });
    expect(gate.denied).toBeUndefined();
    expect(gate.begunInvocationId).toBe('inv-test-1');
    const result = await executeGrantedTool({
      tool: makeTool('mcp:srv:always-reader'),
      toolId: 'mcp:srv:always-reader',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:msg:m-e2i:call:0',
      begunInvocationId: 'inv-test-1',
    });
    expect(result.output).toBe('stub-ok');
    expect(settlements).toEqual([
      expect.objectContaining({
        invocationId: 'inv-test-1',
        ok: true,
        detail: 'no-persisting-effects',
      }),
    ]);
  });

  it('终检轮（Edge-E3）：intent 落账抛错 → settle ok:false（effect-intent-record-failed:*）后原样重抛，handler 不执行', async () => {
    const settlements: GatewayEffectSettlement[] = [];
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: makeBeginInvocation().fn,
      recordEffectIntent: async () => {
        throw new Error('intent store offline');
      },
      settleEffect: async (s) => {
        settlements.push(s);
      },
    });
    const exec = vi.fn(async () => ({ title: 't', output: 'should-not-run' }));
    await expect(
      executeGrantedTool({
        tool: makeTool('save_craft_doc', exec as never),
        toolId: 'save_craft_doc',
        params: {},
        ctx: makeCtx(),
        origin: 'model',
        occurrenceKey: 'model:sess-gw-dispatch:msg:m-e3:call:0',
      }),
    ).rejects.toThrow('intent store offline');
    expect(exec).not.toHaveBeenCalled();
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.invocationId).toBe('inv-test-1');
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toBe('effect-intent-record-failed:intent store offline');
  });

  it('occurrence 重投递复用宿主 invocationId：同 key 二次执行 → in-flight 拒（不重复执行 handler）', async () => {
    const execCalls: string[] = [];
    const { fn: begin } = makeBeginInvocation();
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: begin,
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
    });
    const tool = makeTool('save_craft_doc', async () => {
      execCalls.push('exec');
      return { title: 't', output: 'applied' };
    });
    const input = {
      tool,
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model' as const,
      occurrenceKey: 'model:sess-gw-dispatch:call-dup',
    };
    const first = await executeGrantedTool(input);
    expect(first.output).toBe('applied');
    const second = await executeGrantedTool(input);
    expect(second.output).toContain('still in flight');
    expect(execCalls).toEqual(['exec']); // handler 只执行一次
  });

  it('occurrence 冲突（args-mismatch）→ typed 冲突结果，handler 不执行', async () => {
    const exec = vi.fn(async () => ({ title: 't', output: 'x' }));
    const { fn: begin } = makeBeginInvocation({
      decide: () => ({
        status: 'conflict',
        invocationId: 'inv-test-conflict',
        reason: 'args-mismatch',
        detail: 'args hash mismatch: abc != def',
      }),
    });
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: begin,
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
    });
    const result = await executeGrantedTool({
      tool: makeTool('save_craft_doc', exec as never),
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-conflict',
    });
    expect(result.output).toContain('gateway-invocation-conflict');
    expect(result.output).toContain('reason=args-mismatch');
    expect(exec).not.toHaveBeenCalled();
  });

  it('occurrence 已结算复用：ok:true → 投影 durable 结果（不重执行）；ok:false → Error: 前缀', async () => {
    const exec = vi.fn(async () => ({ title: 't', output: 'x' }));
    const { fn: begin } = makeBeginInvocation({
      decide: (key) =>
        key.endsWith(':reused-ok')
          ? {
              status: 'reused',
              invocationId: 'inv-r1',
              ok: true,
              detail: 'previously applied 3 rows',
            }
          : undefined,
    });
    // ok:false 分支单独 decide
    const { fn: beginFail } = makeBeginInvocation({
      decide: () => ({
        status: 'reused',
        invocationId: 'inv-r2',
        ok: false,
        detail: 'previously failed',
      }),
    });
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: begin,
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
    });
    const okResult = await executeGrantedTool({
      tool: makeTool('save_craft_doc', exec as never),
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:reused-ok',
    });
    expect(okResult.output).toBe('previously applied 3 rows');
    expect(
      (okResult.metadata as { durableInvocationReplay?: boolean } | undefined)
        ?.durableInvocationReplay,
    ).toBe(true);
    expect(exec).not.toHaveBeenCalled();

    __clearGatewayServicesForTest();
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: beginFail,
      recordEffectIntent: async () => {},
      settleEffect: async () => {},
    });
    const failResult = await executeGrantedTool({
      tool: makeTool('save_craft_doc', exec as never),
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:reused-fail',
    });
    expect(failResult.output).toBe('Error: previously failed');
    expect(exec).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// MR-1 check（评审修订——outputSchema 声明合约的 settle 诚实性）：
// research/tool-execution-gateway.md「outputSchema 有声明却缺 structuredContent 或无效：
// RESULT_INVALID；已发生副作用仍记录 receipt/effectOutcome，不能当未执行重试」的
// durable settle 面落地。structuredContent 内核约定落点 = result.metadata.structuredContent。
// ─────────────────────────────────────────────────────────────────────────────

describe('executeGrantedTool（outputSchema 声明合约 → applied 采信）', () => {
  function registerSchemaTool(id: string, outputSchema: unknown): void {
    registerExternalToolManifest({
      id,
      revision: 'rev-os-1',
      effects: ['write'],
      allowedScope: 'remote-resource',
      inputSchema: { type: 'object' },
      outputSchema,
      replay: 'idempotent-with-receipt',
      concurrency: 'resource-serialized',
      confirmation: 'always',
      trustedPolicyMetadata: false,
    });
  }

  it('声明 outputSchema（object）缺 structuredContent → settle ok:false（result-invalid:missing-structured-content，不采信 confirmed）', async () => {
    const { settlements } = installDurableHooks();
    registerSchemaTool('mcp:srv:schema-missing', { type: 'object' });
    const result = await executeGrantedTool({
      tool: makeTool('mcp:srv:schema-missing', async () => ({
        title: 't',
        output: 'prose success',
      })),
      toolId: 'mcp:srv:schema-missing',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-sch-1',
    });
    // 工具结果照常上抛（resolved 面）；只有应用证据判定翻 unknown（receipt 留账，不当未执行重试）
    expect(result.output).toBe('prose success');
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toContain('result-invalid:missing-structured-content');
  });

  it('A2 残余修复：schema 合型 structuredContent 但无应用证据 → 不可确认（unproven-external-effect:no-application-evidence）', async () => {
    const { settlements } = installDurableHooks();
    registerSchemaTool('mcp:srv:schema-ok', { type: 'object' });
    await executeGrantedTool({
      tool: makeTool('mcp:srv:schema-ok', async () => ({
        title: 't',
        output: 'applied',
        metadata: { structuredContent: { rows: 3 } },
      })),
      toolId: 'mcp:srv:schema-ok',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-sch-2',
    });
    // A2 残余修复：结构有效 ≠ 已应用。外部件缺第一方 application-evidence → 保守
    // unknown（ok:false），即使 outputSchema 合约满足——外部结果元数据不可信。
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toContain('unproven-external-effect:no-application-evidence');
    expect(settlements[0]?.detail).toContain('applied');
  });

  it('A2 残余修复（负例）：schema 合型但 structuredContent.ok===false → 失败（结构有效不确认失败值）', async () => {
    const { settlements } = installDurableHooks({
      evidenceAdapters: ['test-external-evidence@v1'],
    });
    registerSchemaTool('mcp:srv:schema-false', {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
    });
    await executeGrantedTool({
      tool: makeTool('mcp:srv:schema-false', async () => ({
        title: 't',
        output: 'applied',
        metadata: { structuredContent: { ok: false } },
        // 即使携带受信证据，显式失败值优先——schema 合型 + applied receipt 也不确认失败。
        effectEvidence: { adapter: 'test-external-evidence@v1', applied: true, verifiedBy: 'test' },
      })),
      toolId: 'mcp:srv:schema-false',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-sch-false',
    });
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toBe('structured-content-reports-failure:applied');
  });

  it('A2 残余修复（正例）：注册受信外部 adapter + applied receipt + schema 合型 → ok:true', async () => {
    const { settlements } = installDurableHooks({
      evidenceAdapters: ['test-external-evidence@v1'],
    });
    registerSchemaTool('mcp:srv:schema-receipt', {
      type: 'object',
      properties: { rows: { type: 'number' } },
      required: ['rows'],
    });
    await executeGrantedTool({
      tool: makeTool('mcp:srv:schema-receipt', async () => ({
        title: 't',
        output: 'applied',
        metadata: { structuredContent: { rows: 3 } },
        effectEvidence: {
          adapter: 'test-external-evidence@v1',
          applied: true,
          verifiedBy: 'test:external',
        },
      })),
      toolId: 'mcp:srv:schema-receipt',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-sch-receipt',
    });
    expect(settlements).toEqual([expect.objectContaining({ ok: true, detail: 'applied' })]);
  });

  it('A2 残余修复：builtin 常量 adapter 不给外部件供证（builtin-evidence-adapter-not-accepted-for-external）', async () => {
    const { settlements } = installDurableHooks({
      evidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    registerSchemaTool('mcp:srv:schema-builtin-ev', { type: 'object' });
    await executeGrantedTool({
      tool: makeTool('mcp:srv:schema-builtin-ev', async () => ({
        title: 't',
        output: 'applied',
        metadata: { structuredContent: { rows: 3 } },
        effectEvidence: {
          adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
          applied: true,
          verifiedBy: 'forged',
        },
      })),
      toolId: 'mcp:srv:schema-builtin-ev',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-sch-builtin-ev',
    });
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toContain('builtin-evidence-adapter-not-accepted-for-external');
  });

  it('声明 outputSchema（object）+ 供给 string 载荷 → 顶层类型不符 → ok:false（result-invalid:structured-content-type-mismatch）', async () => {
    const { settlements } = installDurableHooks();
    registerSchemaTool('mcp:srv:schema-mismatch', { type: 'object' });
    await executeGrantedTool({
      tool: makeTool('mcp:srv:schema-mismatch', async () => ({
        title: 't',
        output: 'applied',
        metadata: { structuredContent: 'flat string payload' },
      })),
      toolId: 'mcp:srv:schema-mismatch',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-sch-3',
    });
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toContain(
      'result-invalid:type mismatch: expected "object", got string',
    );
  });

  it('A2 check 轮（判序钉）：schema 违约先于受信证据——违构载荷 + 受信 adapter 回执仍 result-invalid（不 applied）', async () => {
    // 对抗形态：外部件结果携带受信 adapter 的 applied 回执（宿主已登记该 adapter）但
    // structuredContent 违反声明的 outputSchema（required 缺失）——结果有效性门先判：
    // 违约即失败，回执不掩盖结构真相（判序锚：violation 分支在 evidenceTrusted 之前）。
    const { settlements } = installDurableHooks({
      evidenceAdapters: ['test-external-evidence@v1'],
    });
    registerSchemaTool('mcp:srv:schema-violent-receipt', {
      type: 'object',
      properties: { rows: { type: 'number' } },
      required: ['rows'],
    });
    await executeGrantedTool({
      tool: makeTool('mcp:srv:schema-violent-receipt', async () => ({
        title: 't',
        output: 'applied',
        metadata: { structuredContent: { unrelated: true } }, // 缺 required rows = 违约
        effectEvidence: {
          adapter: 'test-external-evidence@v1',
          applied: true,
          verifiedBy: 'test:ordering',
        },
      })),
      toolId: 'mcp:srv:schema-violent-receipt',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-sch-violation-order',
    });
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.ok).toBe(false); // 违约优先：不受信回执翻转
    expect(settlements[0]?.detail).toContain('result-invalid:');
    expect(settlements[0]?.detail).not.toContain(
      'builtin-evidence-adapter-not-accepted-for-external',
    );
  });

  it('A2 修复轮：未声明 outputSchema 的外部件 → resolved 非失败形态仍不可采信（unproven-external-effect，ok:false）', async () => {
    const { settlements } = installDurableHooks();
    registerSchemaTool('mcp:srv:no-schema', undefined);
    await executeGrantedTool({
      tool: makeTool('mcp:srv:no-schema', async () => ({ title: 't', output: 'applied' })),
      toolId: 'mcp:srv:no-schema',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-ext-1',
    });
    // A2：外部件唯一采信面 = 声明 outputSchema + 合型 structuredContent。无声明 =
    // 应用不可证明 → ok:false（receipt 留账，AC-04 保守 unknown，不当未执行重试）。
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toContain('unproven-external-effect');
    expect(settlements[0]?.detail).toContain('applied');
  });

  it('A2 修复轮：外部 metadata.ok===true 自证不采信（无声明 schema 时同样 unproven）', async () => {
    const { settlements } = installDurableHooks();
    registerSchemaTool('mcp:srv:self-attest', undefined);
    await executeGrantedTool({
      tool: makeTool('mcp:srv:self-attest', async () => ({
        title: 't',
        output: 'applied',
        metadata: { ok: true },
      })),
      toolId: 'mcp:srv:self-attest',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-ext-2',
    });
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toContain('unproven-external-effect');
  });

  it('A2 残余修复：builtin 无第一方证据 → resolved 散文不确认（unproven-builtin-effect，任意非 Error 散文不构成应用证据）', async () => {
    const { settlements } = installDurableHooks({
      evidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    await executeGrantedTool({
      tool: makeTool('save_craft_doc', async () => ({
        title: 't',
        output: 'applied（散文自述，无回执）',
      })),
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-builtin-1',
    });
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toContain('unproven-builtin-effect:no-application-evidence');
  });

  it('A2 残余修复（正例）：builtin 第一方 adapter + 效果点回执 → ok:true（合法确认通道）', async () => {
    const { settlements } = installDurableHooks({
      evidenceAdapters: [SHELL_EFFECT_EVIDENCE_ADAPTER],
    });
    await executeGrantedTool({
      tool: makeTool('save_craft_doc', async () => ({
        title: 't',
        output: 'applied',
        effectEvidence: {
          adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
          applied: true,
          verifiedBy: 'write_file',
        },
      })),
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-builtin-receipt',
    });
    expect(settlements[0]?.ok).toBe(true);
    expect(settlements[0]?.detail).toBe('applied');
  });

  it('A2 残余修复：adapter 未登记（宿主不认）→ 即使 builtin 常量形态也不确认', async () => {
    const { settlements } = installDurableHooks(); // 无 applicationEvidenceAdapters
    await executeGrantedTool({
      tool: makeTool('save_craft_doc', async () => ({
        title: 't',
        output: 'applied',
        effectEvidence: {
          adapter: SHELL_EFFECT_EVIDENCE_ADAPTER,
          applied: true,
          verifiedBy: 'test',
        },
      })),
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-builtin-unreg',
    });
    expect(settlements[0]?.ok).toBe(false);
    expect(settlements[0]?.detail).toContain('unproven-builtin-effect:no-application-evidence');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 修复轮专项：B4 run-frozen 装配 / B6/A4 环境旗标 fail-closed / A6 builtin 真指纹 /
// prepareGatewayInvocation 判别映射。
// ─────────────────────────────────────────────────────────────────────────────
describe('B4 run-frozen 装配（首执行闩锁重装拒）', () => {
  it('未接纳任何执行 → 可重装（代数递增）；granted 执行后重装 → gateway-services-frozen', async () => {
    installDurableHooks();
    const gen1 = getGatewayRegistrationGeneration();
    // 未执行任何工具 → 重装允许
    installGatewayServices({ gatewayMode: 'legacy', durableMode: 'off' });
    expect(getGatewayRegistrationGeneration()).toBe(gen1 + 1);
    // 首次 granted 执行（read 类也算执行边界——executeGrantedTool 即闩）→ 冻结
    await executeGrantedTool({
      tool: makeTool('read_file'),
      toolId: 'read_file',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-freeze',
    });
    expect(() => installGatewayServices({ gatewayMode: 'legacy', durableMode: 'off' })).toThrow(
      'gateway-services-frozen',
    );
  });

  it('无服务执行（库形态）不闩锁（installedServices null 时 markGatewayRunAdmitted 无效）', async () => {
    __clearGatewayServicesForTest();
    await executeGrantedTool({
      tool: makeTool('read_file'),
      toolId: 'read_file',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:call-nolatch',
    });
    expect(() =>
      installGatewayServices({ gatewayMode: 'legacy', durableMode: 'off' }),
    ).not.toThrow();
  });
});

describe('B6/A4 环境旗标解析（显式非法值不静默回落）', () => {
  it('ORISON_TOOL_GATEWAY：缺省 legacy；合法值直通；显式非法 → {ok:false,invalid-env-flag}', () => {
    expect(resolveGatewayModeFromEnv({} as NodeJS.ProcessEnv)).toEqual({
      ok: true,
      value: 'legacy',
    });
    expect(
      resolveGatewayModeFromEnv({ ORISON_TOOL_GATEWAY: 'enforce' } as NodeJS.ProcessEnv),
    ).toEqual({
      ok: true,
      value: 'enforce',
    });
    expect(resolveGatewayModeFromEnv({ ORISON_TOOL_GATEWAY: 'yolo' } as NodeJS.ProcessEnv)).toEqual(
      {
        ok: false,
        kind: 'invalid-env-flag',
        flag: 'CLOSURE_TOOL_GATEWAY',
        raw: 'yolo',
        allowed: ['legacy', 'compat', 'enforce'],
      },
    );
  });

  it('ORISON_DURABLE_RUNS：缺省 off；显式非法 → {ok:false}（空串同样非法，不回落 off）', () => {
    expect(resolveDurableRunsModeFromEnv({} as NodeJS.ProcessEnv)).toEqual({
      ok: true,
      value: 'off',
    });
    expect(
      resolveDurableRunsModeFromEnv({ ORISON_DURABLE_RUNS: 'record' } as NodeJS.ProcessEnv),
    ).toEqual({
      ok: true,
      value: 'record',
    });
    for (const raw of ['', 'on', 'rec']) {
      expect(
        resolveDurableRunsModeFromEnv({ ORISON_DURABLE_RUNS: raw } as NodeJS.ProcessEnv),
      ).toMatchObject({
        ok: false,
        kind: 'invalid-env-flag',
        raw,
      });
    }
  });
});

describe('A6 builtin revision 指纹（真内容指纹，非工具名 placeholder）', () => {
  it('指纹含 registry id 全集 + shellToolIds + adapter 版本常数；集合变化 → 指纹变化', async () => {
    const { registry } = await import('../src/tool/registry');
    registry.__clearForTest();
    const services = { gatewayMode: 'compat', durableMode: 'off' } as GatewayShellServices;
    const base = computeBuiltinRevisionFingerprint(services);
    expect(base).toMatch(
      new RegExp(
        `^builtin-registry-sha256:[0-9a-f]{16}@${BUILTIN_ADAPTER_REVISION.replace(/[/\\^$*+?.()|[\]{}-]/g, '\\$&')}$`,
      ),
    );
    registry.register(makeTool('zzz_new_tool'));
    const grown = computeBuiltinRevisionFingerprint(services);
    expect(grown).not.toBe(base); // id 集变化即刻反映
    // shellToolIds 注入同样进指纹
    const withShell = computeBuiltinRevisionFingerprint({
      ...services,
      shellToolIds: ['shell_only_handler'],
    });
    expect(withShell).not.toBe(grown);
    // 未装配（null）→ undefined（durable off/库形态不铸指纹）
    expect(computeBuiltinRevisionFingerprint(null)).toBeUndefined();
    registry.__clearForTest();
  });

  it('A6 残余修复：同 id 集改 schema → 指纹变（IDs-only 指纹缺陷的回归锚）', async () => {
    const { registry } = await import('../src/tool/registry');
    const services = { gatewayMode: 'compat', durableMode: 'off' } as GatewayShellServices;
    // id 集不变（同一 'same_id_tool'），参数 schema 变（string → number 字段）。
    registry.__clearForTest();
    registry.register({
      id: 'same_id_tool',
      description: 'v1',
      parameters: z.object({ target: z.string() }),
      execute: async () => ({ title: 't', output: 'x' }),
    });
    const v1 = computeBuiltinRevisionFingerprint(services);
    registry.__clearForTest();
    registry.register({
      id: 'same_id_tool',
      description: 'v2（schema 收紧/变更）',
      parameters: z.object({ target: z.number(), extra: z.array(z.string()) }),
      execute: async () => ({ title: 't', output: 'x' }),
    });
    const v2 = computeBuiltinRevisionFingerprint(services);
    expect(v1).toMatch(/^builtin-registry-sha256:/);
    expect(v2).not.toBe(v1); // 同 id 改 schema → 新 revision（陈旧绑定以 tool-revision-mismatch 冲突暴露）
    registry.__clearForTest();
  });

  it('A6 残余修复：同 id 集改 capability 档位 → 指纹变（classify 参数化正控）', async () => {
    const { registry } = await import('../src/tool/registry');
    registry.__clearForTest();
    registry.register(makeTool('capability_flip_tool'));
    const services = { gatewayMode: 'compat', durableMode: 'off' } as GatewayShellServices;
    const asWrite = computeBuiltinRevisionFingerprint(services, () => 'write');
    const asRead = computeBuiltinRevisionFingerprint(services, () => 'read');
    expect(asWrite).not.toBe(asRead); // 能力表调整（同 id 改档）即刻反映进指纹
    registry.__clearForTest();
  });

  it('A6 残余修复：shell 件 descriptor 可注入（同 id 集换 descriptor → 指纹变）', async () => {
    const services = {
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['shell_only_handler'],
    } as GatewayShellServices;
    const defaultDescriptor = computeBuiltinRevisionFingerprint(services);
    const bumped = computeBuiltinRevisionFingerprint({
      ...services,
      shellToolDescriptors: { shell_only_handler: 'shell-handlers@v2' },
    });
    expect(defaultDescriptor).toMatch(/^builtin-registry-sha256:/);
    expect(bumped).not.toBe(defaultDescriptor); // 宿主 descriptor 演进显式递增 → 陈旧绑定失效
  });

  it('A6 check 轮 self-fix：数值 bound 是 public 面（minValue/maxValue）→ 投影进 descriptor；同 shape 收紧 bound → 指纹变', async () => {
    // descriptor 级：projection 直接可见（min-only / max-only / 双面 / unset）。
    expect(
      builtinToolDescriptor({ id: 'n', parameters: z.object({ v: z.number().min(0) }) }),
    ).toContain('v:number{min=0}');
    expect(
      builtinToolDescriptor({ id: 'n', parameters: z.object({ v: z.number().max(9) }) }),
    ).toContain('v:number{max=9}');
    expect(
      builtinToolDescriptor({ id: 'n', parameters: z.object({ v: z.number().min(1).max(10) }) }),
    ).toContain('v:number{min=1,max=10}');
    expect(builtinToolDescriptor({ id: 'n', parameters: z.object({ v: z.number() }) })).toContain(
      'v:number',
    );
    expect(
      builtinToolDescriptor({ id: 'n', parameters: z.object({ v: z.number() }) }),
    ).not.toContain('v:number{');
    // .int() 不落 minValue/maxValue（probe 2026-10-03）——谓词仍归 adapter 常数声明边界。
    expect(
      builtinToolDescriptor({ id: 'n', parameters: z.object({ v: z.number().int() }) }),
    ).not.toContain('v:number{');
    // 指纹级：同 id 集同 shape，仅收紧数值 bound → 指纹必变（IDs/shape-only 指纹缺陷回归锚）。
    const { registry } = await import('../src/tool/registry');
    const services = { gatewayMode: 'compat', durableMode: 'off' } as GatewayShellServices;
    registry.__clearForTest();
    registry.register({
      id: 'bounded_tool',
      description: 'v1',
      parameters: z.object({ chapter: z.number() }),
      execute: async () => ({ title: 't', output: 'x' }),
    });
    const unbounded = computeBuiltinRevisionFingerprint(services);
    registry.__clearForTest();
    registry.register({
      id: 'bounded_tool',
      description: 'v2（仅收紧数值 bound——shape 不变）',
      parameters: z.object({ chapter: z.number().min(1).max(99) }),
      execute: async () => ({ title: 't', output: 'x' }),
    });
    const bounded = computeBuiltinRevisionFingerprint(services);
    expect(bounded).not.toBe(unbounded); // 公开 bound 演进不得静默保持同 revision
    registry.__clearForTest();
  });
});

describe('prepareGatewayInvocation（宿主 begin 判别映射）', () => {
  it('started → prepared（附 manifestRevision）；skip（durable off / 无缝）→ skip', async () => {
    // off 档 → skip
    installGatewayServices({ gatewayMode: 'legacy', durableMode: 'off' });
    const skipped = await prepareGatewayInvocation({
      occurrenceKey: 'k1',
      toolId: 'save_craft_doc',
      origin: 'model',
      ctx: makeCtx(),
      params: {},
      effects: ['write'],
    });
    expect(skipped).toEqual({ status: 'skip' });
    // record 档 + begin → prepared
    __clearGatewayServicesForTest();
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: makeBeginInvocation().fn,
    });
    const prepared = await prepareGatewayInvocation({
      occurrenceKey: 'k2',
      toolId: 'save_craft_doc',
      origin: 'model',
      ctx: makeCtx(),
      params: {},
      effects: ['write'],
    });
    expect(prepared.status).toBe('prepared');
    if (prepared.status === 'prepared') {
      expect(prepared.invocationId).toMatch(/^inv-test-/);
      expect(prepared.manifestRevision).toMatch(/^builtin-registry-sha256:/);
    }
  });

  it('reused ok:false → Error: 前缀投影；conflict → typed 错误（GatewayInvocationConflictError 语义字段）', async () => {
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: makeBeginInvocation({
        decide: (key) =>
          key === 'k-reuse'
            ? {
                status: 'reused',
                invocationId: 'inv-rr',
                ok: false,
                detail: 'previous attempt failed',
              }
            : {
                status: 'conflict',
                invocationId: 'inv-cc',
                reason: 'tool-mismatch',
                detail: 'tool id differs from settled occurrence',
              },
      }).fn,
    });
    const reused = await prepareGatewayInvocation({
      occurrenceKey: 'k-reuse',
      toolId: 'save_craft_doc',
      origin: 'model',
      ctx: makeCtx(),
      params: {},
      effects: ['write'],
    });
    expect(reused).toMatchObject({ status: 'reused', invocationId: 'inv-rr' });
    if (reused.status === 'reused') {
      expect(reused.result.output).toBe('Error: previous attempt failed');
    }
    // conflict 形态：rejected + error-as-data（GatewayInvocationConflictError 构造语义钉死）
    const err = new GatewayInvocationConflictError(
      'k-conf',
      'inv-cc',
      'tool-mismatch',
      'tool id differs',
    );
    expect(err.reason).toBe('tool-mismatch');
    expect(err.invocationId).toBe('inv-cc');
    expect(err.occurrenceKey).toBe('k-conf');
    expect(err.message).toContain('gateway-invocation-conflict|reason=tool-mismatch');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 终检复评（repair re-review 2026-10-03）：CR-44 / CR-53 / CR-63 修复回归。
// ─────────────────────────────────────────────────────────────────────────────
describe('终检复评修复（canonical 非有限数 / reused 空明细 / partial seam）', () => {
  it('CR-44：canonicalArgsHash 对 NaN/Infinity 抛错（不落 "null" 撞哈希）——不同非有限值不得互撞或与 null 撞', async () => {
    const { canonicalArgsHash, canonicalJsonString } = await import('../src/gateway/canonical');
    expect(canonicalJsonString({ a: 1 })).toBe('{"a":1}');
    expect(() => canonicalJsonString({ x: Number.NaN })).toThrow(/non-finite number/);
    expect(() => canonicalJsonString({ x: Number.POSITIVE_INFINITY })).toThrow(/non-finite number/);
    expect(() => canonicalJsonString([Number.NEGATIVE_INFINITY])).toThrow(/non-finite number/);
    // 与 null 不撞：有限域内 {x:null} 与 {x:1} 哈希不同（对照面）
    expect(canonicalArgsHash({ x: null })).not.toBe(canonicalArgsHash({ x: 1 }));
  });

  it('CR-63：partial seam（缺 recordEffectIntent）下 mutating 件 fail-closed 抛错——handler 不执行、不落 no-persisting-effects 假记账', async () => {
    let handlerCalls = 0;
    const settlements: GatewayEffectSettlement[] = [];
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: makeBeginInvocation().fn,
      settleEffect: async (s) => {
        settlements.push(s);
      },
      // 故意缺 recordEffectIntent —— durableServicesForRecord 判缺席返 null
    });
    await expect(
      executeGrantedTool({
        tool: makeTool('save_craft_doc', async () => {
          handlerCalls += 1;
          return { title: 't', output: 'must-not-run' };
        }),
        toolId: 'save_craft_doc',
        params: {},
        ctx: makeCtx(),
        origin: 'model',
        occurrenceKey: 'model:sess-gw-dispatch:msg-cr63:call:0',
      }),
    ).rejects.toThrow(/gateway-record-seam-missing/);
    expect(handlerCalls).toBe(0);
    expect(settlements).toEqual([]); // 不落 'no-persisting-effects' 假记账
  });

  it('CR-63 对照：完整 seam 下同调用正常执行记账（正控）', async () => {
    const { intents } = installDurableHooks();
    const r = await executeGrantedTool({
      tool: makeTool('save_craft_doc', async () => ({ title: 't', output: 'ok' })),
      toolId: 'save_craft_doc',
      params: {},
      ctx: makeCtx(),
      origin: 'model',
      occurrenceKey: 'model:sess-gw-dispatch:msg-cr63b:call:0',
    });
    expect(r.output).toBe('ok');
    expect(intents).toHaveLength(1);
  });

  it('CR-53：reused ok:true 但无明细 → 真值标记 receipt（非空串「成功」）', async () => {
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'record',
      beginInvocation: makeBeginInvocation({
        decide: (key) =>
          key === 'k-null-detail'
            ? { status: 'reused', invocationId: 'inv-nd', ok: true }
            : undefined,
      }).fn,
    });
    const reused = await prepareGatewayInvocation({
      occurrenceKey: 'k-null-detail',
      toolId: 'save_craft_doc',
      origin: 'model',
      ctx: makeCtx(),
      params: {},
      effects: ['write'],
    });
    expect(reused.status).toBe('reused');
    if (reused.status === 'reused') {
      expect(reused.result.output).toBe('durable receipt: confirmed (outcome detail unavailable)');
      expect(reused.result.output).not.toBe('');
    }
  });
});
