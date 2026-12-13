/**
 * E10.2b（task 09-05）W3.5：蒸馏 LLM 缝生产装配 wiring 测试（mirror materialLLMWiring.test.ts）。
 *
 * 钉死（craftDistillLlmCore.ts JSDoc 指定链）：
 * - 档位随 slot 路由：extraction（切条/归类——判别面温度 0）/ review-judge（冲突判定——语义
 *   裁判面温度 0.2，mirror lintIpc classify）；assignment → 窄引用直达环入口 payload.ref。
 * - 缺档/未注入 → default 哨兵 {keyId:'default',modelId:'default'}（环内 resolveModel 自动选择）。
 * - 思考策略随档（assignmentThinkingControl 镜像——非法值不注入）。
 * - maxTokens 调用方传入优先（切条 16384 独立核算——E10.2a CR-2 配套纪律）；缺省 belt 常量。
 * - finishReason 透传（CR-2——截断判定权威信号）。
 *
 * 09-12 子2（复核 H1 重接）：生产面改经网关环入口 runRoutedNativeOneShot——mock 面从 protocol
 * generateText 换到环入口（resolveModel 已上移进环 per-attempt 解析，环行为在
 * modelGatewayFallbackLoop.test.ts 钉死，此处只钉「档位 → payload 组装」）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
  resolveTaskModel,
  assignmentThinkingControl,
  assignmentFallbackChain,
  runRoutedNativeOneShot,
} = vi.hoisted(() => ({
  resolveTaskModel: vi.fn(),
  assignmentThinkingControl: vi.fn(),
  // 09-12 子2：链投影 helper 缺省返 undefined（零链——本文件钉档位/组装面，链行为归
  // modelGatewayFallbackLoop.test.ts）。
  assignmentFallbackChain: vi.fn(() => undefined),
  runRoutedNativeOneShot: vi.fn(),
}));

vi.mock('@closure/desktop-agent', async (original) => ({
  ...(await original<typeof import('@closure/desktop-agent')>()),
  resolveTaskModel,
  assignmentThinkingControl,
  assignmentFallbackChain,
}));

import {
  CRAFT_DISTILL_DEFAULT_MAX_TOKENS,
  installCraftDistillLlmCoreProduction,
} from '../main/ipc/toolHandlers/craftDistillLlmCore';
import {
  __clearCraftDistillLlmCoreForTest,
  __getCraftDistillLlmCoreForTest,
} from '../main/ipc/toolHandlers/craftDistillPipeline';

/** 取第 i 次环入口调用的 payload（ref + request）。 */
function nativeInputAt(i: number): {
  modelRef: { keyId: string; modelId: string };
  system?: string;
  user: string;
  generation: { temperature?: number; thinking?: unknown };
  maxOutputTokens?: number;
} {
  return runRoutedNativeOneShot.mock.calls[i]![0];
}

import { openFinitePipelineWiring } from './finitePipelineWiringFixture';
let finite: Awaited<ReturnType<typeof openFinitePipelineWiring>>;
beforeEach(async () => {
  finite = await openFinitePipelineWiring('craft-distill', (input) =>
    runRoutedNativeOneShot(input),
  );
});
afterEach(async () => {
  await finite.close();
});
const NATIVE_SUBJECT = {};

describe('installCraftDistillLlmCoreProduction（生产装配链）', () => {
  it('extraction 档：档位 key + 窄引用 + 温度 0 + maxTokens 传入优先 + 思考随档', async () => {
    vi.clearAllMocks();
    resolveTaskModel.mockReturnValue({ keyId: 'key-ext', modelId: 'extractor-x', thinking: 'low' });
    assignmentThinkingControl.mockReturnValue({ level: 'low' });
    runRoutedNativeOneShot.mockImplementation(async () => ({ text: '[]' }));
    installCraftDistillLlmCoreProduction();
    const core = __getCraftDistillLlmCoreForTest()!;
    expect(core).not.toBeNull();

    const out = await finite.generate(core, {
      ...NATIVE_SUBJECT,
      slot: 'extraction',
      system: 'SYS',
      user: 'USER',
      maxTokens: 16384,
    });
    expect(out).toMatchObject({ text: '[]' });
    expect(resolveTaskModel).toHaveBeenCalledWith('extraction');
    const input = nativeInputAt(0);
    expect(input.modelRef).toEqual({ keyId: 'key-ext', modelId: 'extractor-x' });
    expect(input.user).toBe('USER');
    expect(input.system?.trim()).toBe(
      '<section name="instructions">\n<instructions>\nSYS\n</instructions>\n</section>',
    );
    expect(input.generation.temperature).toBe(0);
    expect(input.maxOutputTokens).toBe(16384); // 调用方预算优先（切条独立核算不落缺省）
    expect(input.generation.thinking).toEqual({ level: 'low' });
  });

  it('review-judge 档（冲突判定）：档位 key + 温度 0.2（语义裁判面，mirror lintIpc classify）+ 缺省 maxTokens belt', async () => {
    vi.clearAllMocks();
    resolveTaskModel.mockReturnValue(undefined);
    assignmentThinkingControl.mockReturnValue(undefined);
    runRoutedNativeOneShot.mockImplementation(async () => ({
      text: '{"dispute":false,"reason":"r"}',
    }));
    installCraftDistillLlmCoreProduction();
    await finite.generate(__getCraftDistillLlmCoreForTest()!, {
      ...NATIVE_SUBJECT,
      slot: 'review-judge',
      user: 'ONLY-USER',
    });

    expect(resolveTaskModel).toHaveBeenCalledWith('review-judge');
    // 缺档 → default 哨兵（环内 resolveModel 自动选择）。
    const input = nativeInputAt(0);
    expect(input.modelRef).toEqual({ keyId: 'default', modelId: 'default' });
    expect(input.generation.temperature).toBe(0.2);
    expect(input.maxOutputTokens).toBe(CRAFT_DISTILL_DEFAULT_MAX_TOKENS); // 缺省 belt
    expect(input.system).toBeUndefined();
    expect(input.user).toBe('ONLY-USER'); // system 缺省不占位
    expect('thinking' in input.generation).toBe(false); // 无思考注入
  });

  it('finishReason 透传（CR-2）：协议层停因进 seam 返回——切条截断判定的权威信号', async () => {
    vi.clearAllMocks();
    resolveTaskModel.mockReturnValue(undefined);
    assignmentThinkingControl.mockReturnValue(undefined);
    installCraftDistillLlmCoreProduction();
    // 'length' = 输出被 token 上限截断（GenerationFinishReason）→ 透传。
    runRoutedNativeOneShot.mockImplementation(async () => ({
      text: '[{"condensed"',
      finishReason: 'length',
    }));
    const out = await finite.generate(__getCraftDistillLlmCoreForTest()!, {
      ...NATIVE_SUBJECT,
      slot: 'extraction',
      user: 'U',
    });
    expect(out.text).toBe('[{"condensed"');
    expect(out.finishReason).toBe('length');
    // 端点未回报停因 → undefined 透传（调用方无启发式回退——切条 JSON 截断必然解析失败）。
    finite.newAction(__getCraftDistillLlmCoreForTest()!);
    runRoutedNativeOneShot.mockImplementationOnce(async () => ({ text: '[]', usage: undefined }));
    const out2 = await finite.generate(__getCraftDistillLlmCoreForTest()!, {
      ...NATIVE_SUBJECT,
      slot: 'extraction',
      user: 'U',
    });
    expect(out2.finishReason).toBeUndefined();
    expect(await runRoutedNativeOneShot.mock.results.at(-1)!.value).not.toHaveProperty(
      'finishReason',
    );
  });
});

it('standalone watcher has no author intake and cannot dispatch', async () => {
  vi.clearAllMocks();
  installCraftDistillLlmCoreProduction();
  await expect(
    __getCraftDistillLlmCoreForTest()!.generateText({
      slot: 'extraction',
      user: 'unassociated watcher',
    }),
  ).rejects.toThrow('craft-distill-author-intake-required');
  expect(runRoutedNativeOneShot).not.toHaveBeenCalled();
  expect(finite.facts().attempts).toEqual([]);
});

describe('teardown', () => {
  it('清装配内核（用例隔离——未装配态 = llm-unavailable 挂起路径）', () => {
    __clearCraftDistillLlmCoreForTest();
    expect(__getCraftDistillLlmCoreForTest()).toBeNull();
  });
});
