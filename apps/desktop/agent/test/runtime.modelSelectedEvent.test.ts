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
import type { ChildStreamEvent } from '../src/types';
import type { GenerateFn } from '../src/nodes/llm-node';

// ─────────────────────────────────────────────────────────────────────────────
// 9.8 创作模式 W3（design D9/§3）：「选中哪个模型」事件 + eventRole 模型后缀 + sceneTag
// 计量标签。mirror W1 wiring 测试骨架（runLoop 透传包装——只记录不改行为）。
//
// 断言面：
// 1. override 解析出实收 ref → 恰发一次 'model-selected'（keyId/modelId 与 resolvedModelRef
//    同源同值）+ sceneTag 透传（议会计量标签，事件轻量形态）。
// 2. D9 并组后缀：所有 child 事件（started / model-selected）wrapper role 带 `·modelId`
//    ——ChildExecutionGroup 按 role 分组，同 role 多成员按模型分列（零组件改动的实现前提）。
// 3. 无 override（slot 路由）/ 池不可解析 → 零事件（不选模型不冒泡，二态展开）。
// ─────────────────────────────────────────────────────────────────────────────

vi.mock('../src/skill/discovery', () => ({
  discoverSkills: vi.fn(async () => []),
}));

/** 池 fixture：glm 家族 2 员 + deepseek 1 员（家族序 glm → deepseek）。 */
const POOL = [
  { keyId: 'k1', modelId: 'glm-5.3' },
  { keyId: 'k1', modelId: 'glm-5.2' },
  { keyId: 'k2', modelId: 'deepseek-chat' },
];

async function makeRuntime(generate: ReturnType<typeof vi.fn<GenerateFn>>, projectPath: string) {
  const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
  const routing = await import('../src/runtime/taskModelRouting');
  const runtime = createWorkflowRuntime({ generate });
  const session = runtime.createSession({ agentName: 'writer', projectPath });
  return { runtime, session, routing };
}

/** 从 child 事件 spy 里滤出 'model-selected' 事件。 */
function selectionEvents(spy: ReturnType<typeof vi.fn>): ChildStreamEvent[] {
  return spy.mock.calls
    .map((c) => c[0] as ChildStreamEvent)
    .filter((e) => e.event.type === 'model-selected');
}

describe('9.8 W3 — model-selected 事件 + eventRole 后缀（design D9/§3）', () => {
  let projectPath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-model-selected-'));
  });

  afterEach(async () => {
    setTaskSlotResolver(undefined);
    setModelPoolResolver(undefined);
    _setPoolRngForTest(undefined);
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    vi.resetModules();
  });

  it('显式 ref → 恰发一次 model-selected（keyId/modelId 同源）+ sceneTag 透传 + role 带模型后缀', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session } = await makeRuntime(generate, projectPath);
    const emitChildEvent = vi.fn();

    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'keyX::glm-5.1', sceneTag: 'council', emitChildEvent },
    );

    const selected = selectionEvents(emitChildEvent);
    expect(selected).toHaveLength(1);
    const wrapped = selected[0]!;
    expect(wrapped.event).toEqual({
      type: 'model-selected',
      data: { keyId: 'keyX', modelId: 'glm-5.1', sceneTag: 'council' },
    });
    // D9 并组后缀：wrapper role = `<role>·<modelId>`（ChildExecutionGroup 分组键，零组件改动）。
    expect(wrapped.role).toBe('director-agent·glm-5.1');
    expect(wrapped.source).toBe('subagent');
    expect(wrapped.depth).toBe(1);
    // started 起点信号同用 eventRole（全部 child 事件并组一致）。
    const started = emitChildEvent.mock.calls
      .map((c) => c[0] as ChildStreamEvent)
      .find((e) => e.event.type === 'started');
    expect(started?.role).toBe('director-agent·glm-5.1');
  });

  it('池随机（注入 rng）→ 事件 ref = 实收池成员（确定性断言）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session, routing } = await makeRuntime(generate, projectPath);
    routing.setModelPoolResolver(() => POOL);
    routing._setPoolRngForTest(() => 0.99); // 末家族 deepseek
    const emitChildEvent = vi.fn();

    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'pool:bench', emitChildEvent },
    );

    const wrapped = selectionEvents(emitChildEvent)[0]!;
    expect(wrapped.event).toMatchObject({
      type: 'model-selected',
      data: { keyId: 'k2', modelId: 'deepseek-chat' },
    });
    expect(wrapped.role).toBe('director-agent·deepseek-chat');
  });

  it('不传 sceneTag → data 不落键（二态展开——非场景 override 派发无标签）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session } = await makeRuntime(generate, projectPath);
    const emitChildEvent = vi.fn();

    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'keyX::glm-5.1', emitChildEvent },
    );

    const wrapped = selectionEvents(emitChildEvent)[0]!;
    expect(wrapped.event.type === 'model-selected' && 'sceneTag' in wrapped.event.data).toBe(false);
  });

  it('无 override（slot 路由）→ 零 model-selected 事件 + role 无后缀（零回归门）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session, routing } = await makeRuntime(generate, projectPath);
    routing.setTaskSlotResolver((slot) =>
      slot === 'dispatch' ? { keyId: 'wire', modelId: 'slot-dispatch' } : undefined,
    );
    const emitChildEvent = vi.fn();

    await runtime.runAgentWithExplicitSystem(session.id, 'director-agent', {}, { emitChildEvent });

    expect(selectionEvents(emitChildEvent)).toHaveLength(0);
    const started = emitChildEvent.mock.calls
      .map((c) => c[0] as ChildStreamEvent)
      .find((e) => e.event.type === 'started');
    expect(started?.role).toBe('director-agent');
  });

  it('池不可解析（回落 slot）→ 零 model-selected 事件（不选模型不冒泡）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session, routing } = await makeRuntime(generate, projectPath);
    routing.setTaskSlotResolver((slot) =>
      slot === 'dispatch' ? { keyId: 'wire', modelId: 'slot-dispatch' } : undefined,
    );
    const emitChildEvent = vi.fn();

    await runtime.runAgentWithExplicitSystem(
      session.id,
      'director-agent',
      {},
      { modelOverride: 'pool:gone', emitChildEvent },
    );

    expect(selectionEvents(emitChildEvent)).toHaveLength(0);
  });

  it('同轮两位成员不同模型 → wrapper role 互异（并组分列的分组键前提）', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '{"ok":true}',
      finishReason: 'stop',
    }));
    const { runtime, session } = await makeRuntime(generate, projectPath);
    const emitChildEvent = vi.fn();

    await Promise.all([
      runtime.runAgentWithExplicitSystem(
        session.id,
        'director-agent',
        {},
        { modelOverride: 'k1::glm-5.3', sceneTag: 'council', emitChildEvent },
      ),
      runtime.runAgentWithExplicitSystem(
        session.id,
        'director-agent',
        {},
        { modelOverride: 'k2::deepseek-chat', sceneTag: 'council', emitChildEvent },
      ),
    ]);

    const roles = selectionEvents(emitChildEvent).map((e) => e.role);
    expect(roles).toContain('director-agent·glm-5.3');
    expect(roles).toContain('director-agent·deepseek-chat');
  });
});
