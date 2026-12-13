import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { runGatewayPolicyFixture as runPolicyFixture } from './scriptedNativeFixtures';
import { registry } from '../src/tool/registry';
import { defineTool } from '../src/tool/define';
import {
  __clearResearchRecommendationCachesForTest,
  fetchKaoguCoverageForExam,
} from '../src/runtime/researchRecommendation';
import type { SessionMessage, ToolDefinition } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// 09-25 CR 批 CR-1②（e9-6）：agent 侧工具完成层钩子——save_craft_doc(craft_type=kaogu)
// 成功完成 → 即刻清空研究预检 kaogu 覆盖 TTL 微缓存（策展→重燃零延迟；「缓存命中 ⇒ 窗口内
// 无 app 路径收藏差异」由此成立）。seam = runLoop 工具派发段 toolResult 分支（remoteToolProxy
// 的 shell 执行结果回 agent 的唯一汇聚点）。判据全机械：工具名字面 + craft_type 字面 +
// handler metadata.ok 成功标记（拒绝/失败不清）。
// 验证面：fetchKaoguCoverageForExam 的检索行为（缓存被清 → 同键重检索）。
// ─────────────────────────────────────────────────────────────────────────────

describe('runLoop save_craft_doc(kaogu) → kaogu 覆盖缓存写穿失效（CR-1②）', () => {
  beforeEach(() => {
    registry.__clearForTest();
    __clearResearchRecommendationCachesForTest();
  });

  afterEach(() => {
    registry.__clearForTest();
    __clearResearchRecommendationCachesForTest();
    vi.restoreAllMocks();
  });

  /** 真检索面桩（计数 = 缓存 miss 次数）。 */
  function registerCraftStub(): void {
    registry.register(
      defineTool({
        id: 'query_craft',
        description: 'stub',
        parameters: z.object({}),
        execute: (async () => ({
          title: 'query_craft',
          output: '· 考据条目',
          metadata: { count: 1 },
        })) as never,
      }),
    );
  }

  /** save_craft_doc 替身（loop 面本地工具——完成层钩子按 toolResult.metadata.ok 判成功）。 */
  function makeSaveTool(craftType: string, ok: boolean): ToolDefinition {
    return {
      id: 'save_craft_doc',
      description: 'test save_craft_doc',
      parameters: z.object({ craft_type: z.string(), title: z.string(), content: z.string() }),
      execute: async () => ({
        output: ok ? '已存入 craft 参考' : '策展保存失败：磁盘错误。',
        metadata: ok
          ? { ok: true, filePath: '/x.md', craftId: 'slug', craftType, indexed: true }
          : { ok: false, error: 'disk' },
      }),
    };
  }

  function userMsg(): SessionMessage {
    return { id: 'u1', role: 'user', content: '把这条考据存起来', createdAt: Date.now() };
  }

  async function runOneSaveTurn(tool: ToolDefinition, craftType: string): Promise<void> {
    let calls = 0;
    await runPolicyFixture({
      sessionId: 's1',
      projectPath: '.',
      messages: [userMsg()],
      systemPrompt: 'sys',
      tools: [tool],
      maxSteps: 4,
      permissionMode: 'execution', // write 类工具需授权 execution 作用域过 assertToolAllowed
      generate: async () => {
        calls++;
        if (calls === 1) {
          return {
            content: '存考据',
            toolCalls: [
              {
                id: 'call_1',
                name: 'save_craft_doc',
                arguments: JSON.stringify({
                  craft_type: craftType,
                  title: '急诊流程考据',
                  content: '# x',
                }),
              },
            ],
            finishReason: 'tool_calls' as const,
          };
        }
        return { content: '完成', toolCalls: undefined, finishReason: 'stop' as const };
      },
      onMessage: () => {},
      abort: new AbortController().signal,
    });
  }

  it('kaogu 策展成功（ok:true）→ 缓存即刻失效：同键 fetch 重检索', async () => {
    registerCraftStub();
    await fetchKaoguCoverageForExam('C:\\proj', '都市文写急诊科女医生', 1000); // prime（call 1）

    await runOneSaveTurn(makeSaveTool('kaogu', true), 'kaogu');

    const after = await fetchKaoguCoverageForExam('C:\\proj', '都市文写急诊科女医生', 1000);
    expect(after.coverage).toBe('· 考据条目');
    expect(after.fetchedAt).toBeUndefined(); // 非缓存命中——策展清了缓存，重检索
  });

  it('非 kaogu craft_type（playbook）/ 策展失败（ok:false）→ 缓存不动（TTL 内仍命中）', async () => {
    registerCraftStub();
    await fetchKaoguCoverageForExam('C:\\proj', '都市文写急诊科女医生', 1000); // prime（call 1）

    await runOneSaveTurn(makeSaveTool('playbook', true), 'playbook');
    const hitAfterPlaybook = await fetchKaoguCoverageForExam(
      'C:\\proj',
      '都市文写急诊科女医生',
      1000,
    );
    expect(hitAfterPlaybook.fetchedAt).toBeDefined(); // 仍缓存命中

    __clearResearchRecommendationCachesForTest();
    await fetchKaoguCoverageForExam('C:\\proj', '都市文写急诊科女医生', 1000); // re-prime
    await runOneSaveTurn(makeSaveTool('kaogu', false), 'kaogu'); // 失败策展（ok:false）
    const hitAfterFailure = await fetchKaoguCoverageForExam(
      'C:\\proj',
      '都市文写急诊科女医生',
      1000,
    );
    expect(hitAfterFailure.fetchedAt).toBeDefined(); // 失败不清缓存
  });
});
