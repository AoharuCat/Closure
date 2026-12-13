import { mkdtempSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  setModelPoolResolver,
  setTaskSlotResolver,
  _setPoolRngForTest,
} from '../src/runtime/taskModelRouting';
import type { GenerateFn } from '../src/nodes/llm-node';

// ─────────────────────────────────────────────────────────────────────────────
// 9.8 创作模式 W1（design §1.1/§1.2）：派发缝 modelOverride 接线测试。
//
// 红线收窄声明：既有「断言 generate 实收 modelRef」的 wiring 红线（taskModelRouting.ts
// 头注释）与随机池冲突——池 pick 不确定性使等值断言不可能 → 收窄为「实收 ref ∈ 池」
// + rng 注入缝（_setPoolRngForTest）下的确定性等值断言（design §1.2 wiring 测试收窄）。
//
// runLoop 经 vi.fn(actual) 透传包装（mirror 本家族 CR-002 工厂捕获法）：生产行为零
// 变化，只新增调用记录——窗口/thinking 跟随是 runLoop opts 位的注入（generate opts
// 看不见），唯一可观测面是装配点实参。
// ─────────────────────────────────────────────────────────────────────────────

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

/** 取第 i 次 generate 调用实收的 opts.modelRef（R4 红线形态）。 */
function modelRefAt(
  generate: ReturnType<typeof vi.fn<GenerateFn>>,
  i: number,
): { keyId: string; modelId: string } | undefined {
  return generate.mock.calls[i]?.[4]?.modelRef;
}

/** 取第 i 次 generate 调用实收的 opts.thinking。 */
function thinkingAt(
  generate: ReturnType<typeof vi.fn<GenerateFn>>,
  i: number,
): { level: string; custom?: string } | undefined {
  return generate.mock.calls[i]?.[4]?.thinking;
}

/** 取第 i 次 generate 调用实收的 opts.fallbacks。 */
function fallbacksAt(generate: ReturnType<typeof vi.fn<GenerateFn>>, i: number): unknown {
  return generate.mock.calls[i]?.[4]?.fallbacks;
}

/** 池 fixture：glm 家族 2 员 + deepseek 1 员 + kimi 1 员（家族序 glm → deepseek → kimi）。 */
const COUNCIL_POOL = [
  { keyId: 'k1', modelId: 'glm-5.3' },
  { keyId: 'k1', modelId: 'glm-5.2' },
  { keyId: 'k2', modelId: 'deepseek-chat' },
  { keyId: 'k3', modelId: 'kimi-k3' },
];

/** 序列 rng：按调用序吐预置值。 */
function seqRng(values: number[]): () => number {
  let i = 0;
  return () => values[Math.min(i++, values.length - 1)]!;
}

async function makeRuntime(generate: ReturnType<typeof vi.fn<GenerateFn>>, projectPath: string) {
  const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
  // CR-010 同款：setter 经动态 import 取——resetModules 后静态 import 与 runtime 的
  // 新模块图分叉，静态 setter 写的是旧实例（runtime 读不到）。
  const routing = await import('../src/runtime/taskModelRouting');
  const runtime = createWorkflowRuntime({ generate });
  const session = runtime.createSession({ agentName: 'writer', projectPath });
  return { runtime, session, routing };
}

describe('9.8 W1 接线 — modelOverride：generate 实收 ref（派发缝单点，design §1.1）', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-wire-override-'));
  });

  afterEach(async () => {
    // CR-010 同款：首 test 的动态 import 与静态 import 同实例——静态清理那份共享态；
    // resetModules 之后的各 fresh 实例随 reset 丢弃，无需逐份清理。
    setTaskSlotResolver(undefined);
    setModelPoolResolver(undefined);
    _setPoolRngForTest(undefined);
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  it('pool:<名> + 注入 rng → generate 实收确定性成员（rng=0 → glm 家族首员 glm-5.3）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session, routing } = await makeRuntime(generate, projectPath);
    routing.setModelPoolResolver(() => COUNCIL_POOL);
    routing._setPoolRngForTest(seqRng([0, 0]));

    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'pool:council' },
    );
    expect(generate).toHaveBeenCalledTimes(1);
    expect(modelRefAt(generate, 0)).toEqual({ keyId: 'k1', modelId: 'glm-5.3' });
  });

  it('同一池两次派发换 rng → 不同成员（同轮 fan-out 多样性的接线前提）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session, routing } = await makeRuntime(generate, projectPath);
    routing.setModelPoolResolver(() => COUNCIL_POOL);

    routing._setPoolRngForTest(seqRng([0.99, 0.99])); // 末家族 kimi
    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'pool:council' },
    );
    expect(modelRefAt(generate, 0)).toEqual({ keyId: 'k3', modelId: 'kimi-k3' });

    generate.mockClear();
    routing._setPoolRngForTest(seqRng([0, 0.99])); // glm 家族族内第二员
    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'pool:council' },
    );
    expect(modelRefAt(generate, 0)).toEqual({ keyId: 'k1', modelId: 'glm-5.2' });
  });

  it('pool:<名> 实收 ref ∈ 池（红线收窄断言——不注入 rng 的 Membership 形态）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session, routing } = await makeRuntime(generate, projectPath);
    routing.setModelPoolResolver(() => COUNCIL_POOL);
    // 不注入 rng（Math.random 生产路径）——等值断言不可能，收窄为 ∈ 池。
    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'pool:council' },
    );
    expect(COUNCIL_POOL).toContainEqual(modelRefAt(generate, 0));
  });

  it('显式 ref → generate 实收原样 ref（不校验——stale 由 shell resolveModel 响亮 throw）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session, routing } = await makeRuntime(generate, projectPath);

    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'keyX::glm-5.1' },
    );
    expect(modelRefAt(generate, 0)).toEqual({ keyId: 'keyX', modelId: 'glm-5.1' });
  });

  it('override 生效时 slot 的思考策略/回退链不携带（assignment 整体纪律——裸 ref 无策略位不杂交）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session, routing } = await makeRuntime(generate, projectPath);
    // dispatch 档配齐策略 + 回退链——override 路径全不携带。
    routing.setTaskSlotResolver((slot) =>
      slot === 'dispatch'
        ? {
            keyId: 'wire',
            modelId: 'slot-dispatch',
            thinking: 'high' as const,
            fallbacks: [{ keyId: 'k9', modelId: 'glm-5.3' }],
          }
        : undefined,
    );
    routing.setModelPoolResolver(() => COUNCIL_POOL);
    routing._setPoolRngForTest(seqRng([0, 0]));

    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'pool:council' },
    );
    expect(modelRefAt(generate, 0)).toEqual({ keyId: 'k1', modelId: 'glm-5.3' });
    expect(thinkingAt(generate, 0)).toBeUndefined();
    expect(fallbacksAt(generate, 0)).toBeUndefined();
  });

  it('池不可解析（删池/未注入）→ 回落 slot 路由（多样性降级非可用性降级）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session, routing } = await makeRuntime(generate, projectPath);
    routing.setTaskSlotResolver((slot) =>
      slot === 'dispatch' ? { keyId: 'wire', modelId: 'slot-dispatch' } : undefined,
    );
    // 无池 resolver 注入 + pool: 引用 → 回落 dispatch 档 ref。
    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'pool:gone' },
    );
    expect(modelRefAt(generate, 0)).toEqual({ keyId: 'wire', modelId: 'slot-dispatch' });
  });

  it('不传 modelOverride → slot 路由照旧（零回归门：策略/回退链随档携带）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session, routing } = await makeRuntime(generate, projectPath);
    routing.setTaskSlotResolver((slot) =>
      slot === 'dispatch'
        ? {
            keyId: 'wire',
            modelId: 'slot-dispatch',
            thinking: 'high' as const,
            fallbacks: [{ keyId: 'k9', modelId: 'glm-5.3' }],
          }
        : undefined,
    );

    await runtime.runAgentWithExplicitSystem(session.id, 'director-agent', {}, {});
    expect(modelRefAt(generate, 0)).toEqual({ keyId: 'wire', modelId: 'slot-dispatch' });
    expect((await import('./nativeWorkflowFixture')).lastNativeFixtureInput).toMatchObject({
      thinkingLevel: 'high',
    });
    expect(fallbacksAt(generate, 0)).toEqual([
      { ref: { keyId: 'k9', modelId: 'glm-5.3' }, thinking: undefined },
    ]);
  });
});
