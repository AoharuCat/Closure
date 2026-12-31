import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应（先例：d2DialogueLanes.test.ts
// 同形 mock——piDurable 测试族零 electron 依赖）。
vi.mock('@closure/pi-runtime-host/runtime/modelGateway/modelResolution', async (orig) =>
  (await import('./fixtures/mockModelPort')).mirrorModelMock(orig, () => ({
    resolveModel: (ref: { keyId: string; modelId: string }) => ({
      ...ref,
      protocol: 'openai-compatible',
    }),
    handleGenerateText: async (): Promise<never> => {
      throw new Error(
        'd5 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
    handleGenerateTextStream: async (): Promise<never> => {
      throw new Error(
        'd5 fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
      );
    },
  })),
);
vi.mock('@closure/shell-core/config/modelConfigReaders', () => ({
  readModelConfigFromDisk: () => ({ keys: [] }),
}));

import type { PiNativeOneShotInput, TextGenerationResponse } from '@closure/shared-contracts';
import { openClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';

// ── MR-3 D5 host 级 one-shot 窗口：runNativeOneShot（interface-contract §3，修正语义）──
//
// 与 d5OneShotRouting.test.ts（eligibility/身份派生单元窗）互补：本文件经
// openClosureDialogueHost + 脚本化 gatewayDispatch 驱动**生产 host 实现**，用
// dispatch 计数证明物理模型调用数——D-PORT-02 的零物理重放是可观测事实而非投影：
//   1. 首发恰一次物理派发；wire 上零工具暴露（tools 恒 []）+ 单轮（无工具轮）。
//   2. 同身份（key+attempt）同全载荷重发 → 派发计数不增（零物理重放）+ replayed:true
//      + 内容逐字节同首答 + usage/finishReason 自 native entry 回读。且跨 host 实例
//      （关闭重开、零进程内状态）仍零物理调用——replay 是 durable 事实，不是进程缓存。
//   3. 修正 A1：同身份异载荷（意外漂移）→ typed submission-conflict——分支**可达且
//      正确**（不静默覆盖、不塌缩成新 id）；派发计数不增、无静默二次调用。
//   4. 刻意新调用不塌缩：同 prompt 换 key = 独立调用（两次派发）；同 key attempt 递增
//      = 同 conversation 新子调用（新派发，同累计预算谱系）。
//   5. 修正 A2：history（repair 全量先序载荷）经 seedHistoryIfMissing——已提交轮
//      不重复 seed，wire 上先序轮恰一次 + 末条 user 是本轮输入。
//   6. 修正 A2：流式增量在共享 native 接纳上直通（onDelta 收到 gateway text delta）。
//   7. 修正 A5：maxOutputTokens 经 ::cap assignment 上 provider wire——
//      payload.request.maxTokens = 调用方上限，不被 catalog 上界顶替。
//   8. finishReason 投影：provider 'length' → 'length'；'stop' → 键缺席。
//   9. modelRef 缺席 → typed 'model-unconfigured'（不落任何派发）。

const MODEL_KEY_ID = 'd5-oneshot-key';
const MODEL_ID = 'd5-oneshot-model';
const USAGE = { promptTokens: 21, completionTokens: 9, totalTokens: 30 } as const;

type DispatchHandler = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class DispatchScript {
  readonly calls: GatewayDispatchCall[] = [];
  private readonly handlers: DispatchHandler[] = [];
  push(handler: DispatchHandler): void {
    this.handlers.push(handler);
  }
  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    this.calls.push(call);
    const handler = this.handlers.shift();
    if (handler === undefined) {
      throw new Error(
        `d5 fixture: unexpected gateway dispatch #${this.calls.length} (script exhausted)`,
      );
    }
    return handler(call);
  };
}

function oneShotInput(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> & { invocationKey?: string } = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: 'material-generate',
    invocationKey: 'mat-1:abc000',
    attempt: 1,
    systemPrompt: '系统前缀',
    userContent,
    modelRef: { keyId: MODEL_KEY_ID, modelId: MODEL_ID },
    ...overrides,
  };
}

const root = mkdtempSync(join(tmpdir(), 'mr3-d5-oneshot-'));
const openedHosts: ClosureDialogueHost[] = [];

async function openHost(projectPath: string, script: DispatchScript): Promise<ClosureDialogueHost> {
  const host = await openClosureDialogueHost({
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: script.dispatch }),
  });
  openedHosts.push(host);
  return host;
}

afterEach(async () => {
  while (openedHosts.length > 0) {
    const host = openedHosts.pop();
    if (host !== undefined) await host.close();
  }
});

afterAll(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // Windows 并行负载下 EPERM：尽力清理（piDurableFixture.rmBestEffort 同款语义）。
  }
});

describe('MR-3 D5 host one-shot lane (runNativeOneShot)', () => {
  it('首发：恰一次物理派发；wire 零工具 + 单轮 system/user；结果字段全投影；replayed:false', async () => {
    const projectPath = join(root, 'first');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    let wireTools: unknown = 'unset';
    let wireMessages: Array<{ role: string; content: unknown }> = [];
    script.push(async (call) => {
      wireTools = (call.payload.request as { tools?: unknown }).tools;
      wireMessages = (
        call.payload.request as { messages: Array<{ role: string; content: unknown }> }
      ).messages;
      return { model: MODEL_ID, text: '首发答案', finishReason: 'stop', usage: { ...USAGE } };
    });

    const result = await host.ports.runNativeOneShot(oneShotInput(projectPath, '把素材总结成条目'));

    expect(script.calls.length).toBe(1); // 恰一次物理模型调用
    expect(result.content).toBe('首发答案');
    expect(result.modelRef).toEqual({ keyId: MODEL_KEY_ID, modelId: MODEL_ID });
    expect(result.nativeEntryId).toMatch(/^\d+$/); // native history 证据锚
    expect(result.replayed).toBe(false);
    expect(result.usage).toEqual({ promptTokens: 21, completionTokens: 9, totalTokens: 30 });
    expect('finishReason' in result).toBe(false); // provider 'stop' → 键缺席
    // tools 恒 []（零工具暴露——wire 请求无工具声明）。
    expect(((wireTools as Array<unknown> | undefined) ?? []).length).toBe(0);
    // 单轮单发：wire = 恰 [system, user]（provider 平铺序不设断言序），无历史轮、无工具轮。
    expect([...wireMessages.map((m) => m.role)].sort()).toEqual(['system', 'user']);
    expect(wireMessages.find((m) => m.role === 'user')).toMatchObject({
      role: 'user',
      content: '把素材总结成条目',
    });
    // system 经 provider section 信封平铺（<section name="instructions"> 包裹）——包含即可。
    expect(String(wireMessages.find((m) => m.role === 'system')?.content)).toContain('系统前缀');
  });

  it('D-PORT-02：同身份（key+attempt）同全载荷重发 → 派发计数不增（零物理重放）+ replayed:true + 内容/usage 逐字回读', async () => {
    const projectPath = join(root, 'replay');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    script.push(async () => ({
      model: MODEL_ID,
      text: '唯一答案',
      finishReason: 'stop',
      usage: { ...USAGE },
    }));

    const first = await host.ports.runNativeOneShot(oneShotInput(projectPath, '同一载荷'));
    expect(script.calls.length).toBe(1);
    expect(first.replayed).toBe(false);

    // 脚本已耗尽——若重发触发第二次物理派发，dispatch 会以 script exhausted 失败。
    const second = await host.ports.runNativeOneShot(oneShotInput(projectPath, '同一载荷'));

    expect(script.calls.length).toBe(1); // 零物理重放（计数不增是权威证据）
    expect(second.replayed).toBe(true); // durable 派生（零 projection 事件 + 已提交 entry）
    expect(second.content).toBe(first.content); // 复用同一定稿答案（entry 原文）
    expect(second.nativeEntryId).toBe(first.nativeEntryId);
    // 修正 A4：usage 自已提交 native entry 回读（known committed usage 不丢）。
    expect(second.usage).toEqual(first.usage);
  });

  it('修正 A4：跨 host 实例 durable replay——host 关闭重开后同身份同载荷仍零物理调用（非进程内缓存）', async () => {
    const projectPath = join(root, 'durable-replay');
    const firstScript = new DispatchScript();
    const firstHost = await openHost(projectPath, firstScript);
    firstScript.push(async () => ({
      model: MODEL_ID,
      text: '落盘答案',
      finishReason: 'stop',
      usage: { ...USAGE },
    }));
    const first = await firstHost.ports.runNativeOneShot(oneShotInput(projectPath, 'durable 载荷'));
    expect(first.replayed).toBe(false);
    await firstHost.close();

    // 新 host 实例（同 project 磁盘库；afterEach 会再关一次，幂等）。脚本零 handler——
    // 若重开触发物理派发会以 script exhausted 失败。
    const secondScript = new DispatchScript();
    const secondHost = await openHost(projectPath, secondScript);
    const replayed = await secondHost.ports.runNativeOneShot(
      oneShotInput(projectPath, 'durable 载荷'),
    );
    expect(secondScript.calls.length).toBe(0); // 零新物理调用/零新提交
    expect(replayed.replayed).toBe(true); // durable：提交事实在 native store，不在进程内
    expect(replayed.content).toBe('落盘答案');
    expect(replayed.usage).toEqual({ promptTokens: 21, completionTokens: 9, totalTokens: 30 });
    expect(replayed.nativeEntryId).toBe(first.nativeEntryId);
  });

  it('修正 A1：同身份异载荷（意外漂移）→ typed submission-conflict；派发计数不增（分支可达且正确）', async () => {
    const projectPath = join(root, 'conflict');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    script.push(async () => ({
      model: MODEL_ID,
      text: '首答',
      finishReason: 'stop',
      usage: { ...USAGE },
    }));
    await host.ports.runNativeOneShot(oneShotInput(projectPath, '载荷 A'));
    expect(script.calls.length).toBe(1);

    // 同 key+attempt 不同 userContent——逻辑上是同一调用的载荷漂移：必须 typed 冲突，
    // 不是新 id、不是静默覆盖、不是隐式第二次调用。
    await expect(
      host.ports.runNativeOneShot(oneShotInput(projectPath, '载荷 B（不同内容）')),
    ).rejects.toThrow(/pi one-shot: .*conflict/u);
    expect(script.calls.length).toBe(1);
  });

  it('刻意新调用不塌缩（A1 反面）：同 prompt 换 key = 独立两次派发；同 key attempt 递增 = 新子调用', async () => {
    const projectPath = join(root, 'distinct');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    script.push(async () => ({
      model: MODEL_ID,
      text: '答一',
      finishReason: 'stop',
      usage: { ...USAGE },
    }));
    script.push(async () => ({
      model: MODEL_ID,
      text: '答二',
      finishReason: 'stop',
      usage: { ...USAGE },
    }));
    script.push(async () => ({
      model: MODEL_ID,
      text: '答三（重试）',
      finishReason: 'stop',
      usage: { ...USAGE },
    }));

    // 两个刻意独立的同 prompt 调用：不同 invocationKey——不塌缩、不去重。
    const a = await host.ports.runNativeOneShot(
      oneShotInput(projectPath, '同一个 prompt', { invocationKey: 'mat-2:def000' }),
    );
    const b = await host.ports.runNativeOneShot(
      oneShotInput(projectPath, '同一个 prompt', { invocationKey: 'mat-3:ghi000' }),
    );
    expect(script.calls.length).toBe(2);
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(false);
    expect(a.content).toBe('答一');
    expect(b.content).toBe('答二');
    expect(a.nativeEntryId).not.toBe(b.nativeEntryId);

    // 同 key attempt 递增 = 显式刻意重调用（repair/escalate 语义）：新派发、非 replay。
    const c = await host.ports.runNativeOneShot(
      oneShotInput(projectPath, '同一个 prompt', { invocationKey: 'mat-2:def000', attempt: 2 }),
    );
    expect(script.calls.length).toBe(3);
    expect(c.replayed).toBe(false);
    expect(c.content).toBe('答三（重试）');
  });

  it('修正 A2：repair history 经 seedHistoryIfMissing——已提交轮不重复 seed，wire 先序轮恰一次 + 末条 user 是本轮输入', async () => {
    const projectPath = join(root, 'repair');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    let firstWireUsers: string[] = [];
    let secondWireUsers: string[] = [];
    script.push(async (call) => {
      firstWireUsers = (
        call.payload.request as { messages: Array<{ role: string; content: unknown }> }
      ).messages
        .filter((m) => m.role === 'user')
        .map((m) => String(m.content));
      return { model: MODEL_ID, text: '第一版答案', finishReason: 'stop', usage: { ...USAGE } };
    });
    script.push(async (call) => {
      secondWireUsers = (
        call.payload.request as { messages: Array<{ role: string; content: unknown }> }
      ).messages
        .filter((m) => m.role === 'user')
        .map((m) => String(m.content));
      return { model: MODEL_ID, text: '修复版答案', finishReason: 'stop', usage: { ...USAGE } };
    });

    // attempt 1：普通单发（user A 提交进 native 会话）。
    await host.ports.runNativeOneShot(oneShotInput(projectPath, '初稿指令'));
    expect(firstWireUsers).toEqual(['初稿指令']);

    // attempt 2（repair）：全量载荷重发 history=[user A] + user=修复指令——A 已提交，
    // seedHistoryIfMissing 跳过 → wire 上 A 恰一次，末条是修复指令。
    const repaired = await host.ports.runNativeOneShot(
      oneShotInput(projectPath, '按反馈修复上一稿', {
        attempt: 2,
        history: [{ role: 'user', content: '初稿指令' }],
      }),
    );
    expect(script.calls.length).toBe(2);
    expect(repaired.replayed).toBe(false);
    expect(repaired.content).toBe('修复版答案');
    expect(secondWireUsers).toEqual(['初稿指令', '按反馈修复上一稿']);
  });

  it('修正 A2：流式增量直通（onDelta 收到 gateway text delta，共享 native 接纳上承载）', async () => {
    const projectPath = join(root, 'stream');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    const sleep = (ms: number): Promise<void> =>
      new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
    script.push(async (call) => {
      // 两段流式 delta，间隔 > pi 100ms partial 节流，强制 partial 提交（d2 事件序窗
      // 同款前置——节流窗内的背靠背 delta 会合并且不产生 message_update 帧）。
      call.onDelta?.({ type: 'text', delta: '流式第一段' });
      await sleep(200);
      call.onDelta?.({ type: 'text', delta: '流式第二段' });
      await sleep(200);
      return {
        model: MODEL_ID,
        text: '流式第一段流式第二段',
        finishReason: 'stop',
        usage: { ...USAGE },
      };
    });

    const deltas: string[] = [];
    const result = await host.ports.runNativeOneShot(
      oneShotInput(projectPath, '流式生成', { onDelta: (text) => deltas.push(text) }),
    );
    // 节流合并下 partial 帧数/切分不固定（d2 事件序窗同前置同断言级）：≥1 帧真增量
    // 到达即证明共享 native 接纳上的 delta 直通；每帧都必须是定稿内容的真实前缀片段。
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    const full = '流式第一段流式第二段';
    for (const d of deltas) {
      expect(d.length).toBeGreaterThan(0);
      expect(full).toContain(d);
    }
    expect(result.content).toBe(full);
    expect(result.replayed).toBe(false);
  });

  it('修正 A5：maxOutputTokens 经 ::cap assignment 上 provider wire——payload.request.maxTokens = 调用方上限', async () => {
    const projectPath = join(root, 'cap');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    let wireMaxTokens: unknown = 'unset';
    script.push(async (call) => {
      wireMaxTokens = (call.payload.request as { maxTokens?: unknown }).maxTokens;
      return { model: MODEL_ID, text: '受限答案', finishReason: 'length', usage: { ...USAGE } };
    });

    const result = await host.ports.runNativeOneShot(
      oneShotInput(projectPath, '带上限生成', { maxOutputTokens: 4096 }),
    );
    expect(wireMaxTokens).toBe(4096); // 调用方上限上 wire，不被 catalog 65_536 顶替
    expect(result.finishReason).toBe('length'); // 截断权威信号透传（同轮一并验证）
  });

  it('finishReason 投影：provider stopReason length → finishReason length（截断判定权威信号透传）', async () => {
    const projectPath = join(root, 'length');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    script.push(async () => ({
      model: MODEL_ID,
      text: '被截断的长文……',
      finishReason: 'length',
      usage: { ...USAGE },
    }));
    const result = await host.ports.runNativeOneShot(oneShotInput(projectPath, '续写'));
    expect(result.finishReason).toBe('length');
  });

  it('modelRef 缺席 → typed generation-controls-invalid（零派发）', async () => {
    const projectPath = join(root, 'unconfigured');
    const script = new DispatchScript();
    const host = await openHost(projectPath, script);
    const input = oneShotInput(projectPath, '内容');
    await expect(host.ports.runNativeOneShot({ ...input, modelRef: undefined })).rejects.toThrow(
      'pi one-shot: generation-controls-invalid',
    );
    expect(script.calls.length).toBe(0);
  });
});
