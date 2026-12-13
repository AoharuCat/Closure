import { describe, expect, it, vi } from 'vitest';
import {
  generate,
  setGenerateTextFn,
  type GenerateTextRequest,
} from '../src/provider/ipc-provider';
import { createLlmNode } from '../src/nodes/llm-node';
import { createDefaultContextState, type CacheConfig } from '../src/context/contextManager';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { GenerateResult } from '../src/provider/ipc-provider';

// ─────────────────────────────────────────────────────────────────────────────
// 09-12 usage-panel W2（design §9.6）：taskType 装配测试——mirror
// runtime.fallbackChain.wiring 的「断言钉 mock generate/seam 实收」红线形态：
// - ipc-provider seam 三跳（agent 面）：opts.taskType → body.request.taskType，
//   '' 归一为缺席（两态纪律 mirror sessionKey CR-13）；
// - createLlmNode：LlmNodeDeps.taskType → generate opts（chapter-chain llmDepsFor
//   按 slot 注入的消费端）；
// - makeAgentLoop：AgentLoopDeps.taskType → 主循环 generate opts + 闸门压缩摘要
//   恒标 'context-summary'（流程标签非档位词）；
// - runLoop（CR-1，09-12 子5 CR 批）：leader 车道内压缩摘要经 seam 第 7 参恒标
//   'context-summary'（与链段摘要同族）；缺省未标注路径 wire body 零变化（CR-14
//   形态对拍锚）。
// ─────────────────────────────────────────────────────────────────────────────

function userMsg(content: string): SessionMessage {
  return {
    id: `m-${Math.random().toString(36).slice(2)}`,
    role: 'user',
    content,
    createdAt: Date.now(),
  };
}

describe('ipc-provider taskType 三跳（agent 缝）', () => {
  it('opts.taskType → body.request.taskType 透传', async () => {
    const bodies: GenerateTextRequest[] = [];
    setGenerateTextFn(async (body): Promise<{ text: string; finishReason: string }> => {
      bodies.push(body);
      return { text: 'ok', finishReason: 'stop' };
    });
    await generate([userMsg('hi')], 'sys', [], new AbortController().signal, {
      taskType: 'writer-draft',
    });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.request.taskType).toBe('writer-draft');
  });

  it("'' 归一为缺席（两态纪律——'' ≡ undefined，不占 wire 位）", async () => {
    const bodies: GenerateTextRequest[] = [];
    setGenerateTextFn(async (body): Promise<{ text: string; finishReason: string }> => {
      bodies.push(body);
      return { text: 'ok', finishReason: 'stop' };
    });
    await generate([userMsg('hi')], 'sys', [], new AbortController().signal, { taskType: '' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.request.taskType).toBeUndefined();
    expect('taskType' in bodies[0]!.request).toBe(true); // 键在（值 undefined——序列化自然缺席）
  });

  it('未传 taskType：wire 形态零变化（缺省未标注）', async () => {
    const bodies: GenerateTextRequest[] = [];
    setGenerateTextFn(async (body): Promise<{ text: string; finishReason: string }> => {
      bodies.push(body);
      return { text: 'ok', finishReason: 'stop' };
    });
    await generate([userMsg('hi')], 'sys', [], new AbortController().signal, {
      lane: 'background',
    });
    expect(bodies[0]!.request.taskType).toBeUndefined();
  });
});

describe('createLlmNode taskType 透传（LlmNodeDeps 消费端）', () => {
  it('deps.taskType → generate opts（chapter-chain llmDepsFor(slot) 注入面的终点）', async () => {
    const seenOpts: Array<Parameters<GenerateFn>[4]> = [];
    const generateFn = vi.fn<GenerateFn>(async (_m, _s, _t, _a, opts): Promise<GenerateResult> => {
      seenOpts.push(opts);
      return { content: '{"ok":true}', finishReason: 'stop' };
    });
    const node = createLlmNode(
      {
        nodeId: 'test-node',
        role: 'test-agent',
        contract: null,
        buildPrompt: () => ({ q: 'x' }),
        parseOutput: (): NodeResult => ({ stateKey: 'test-node', artifact: { ok: true } }),
      },
      { generate: generateFn, modelRef: { keyId: 'k', modelId: 'm' }, taskType: 'extraction' },
    );
    await node.run({ run: { artifacts: {} } as unknown as RunSnapshot, requirement: 'test' });
    expect(seenOpts).toHaveLength(1);
    expect(seenOpts[0]?.taskType).toBe('extraction');
  });

  it('deps.taskType 缺省：opts 不带字段（未标注——回归锚）', async () => {
    const seenOpts: Array<Parameters<GenerateFn>[4]> = [];
    const generateFn = vi.fn<GenerateFn>(async (_m, _s, _t, _a, opts): Promise<GenerateResult> => {
      seenOpts.push(opts);
      return { content: '{"ok":true}', finishReason: 'stop' };
    });
    const node = createLlmNode(
      {
        nodeId: 'test-node',
        role: 'test-agent',
        contract: null,
        buildPrompt: () => ({ q: 'x' }),
        parseOutput: (): NodeResult => ({ stateKey: 'test-node', artifact: { ok: true } }),
      },
      { generate: generateFn },
    );
    await node.run({ run: { artifacts: {} } as unknown as RunSnapshot, requirement: 'test' });
    expect(seenOpts[0]?.taskType).toBeUndefined();
  });
});
