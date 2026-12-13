import { finiteHttpModelResolver } from '../finiteModelResolver';
// ── MR-3 D5 leaf A 独立验证（独立上下文）：one-shot 逻辑身份 / 全量载荷 / 流式 / 修复 ──
//
// 独立复验冻结合同（不修改任何 production 代码；全新独立 fixture，与 d5OneShotHost /
// d5OneShotRouting 零文件共享）：
//   - nativeOneShotRouting.deriveOneShotRequestId：`oneshot:${source}:${invocationKey}#${attempt}`，
//     attempt 归一化（<1 / 非整数 → 1）；requestId 不含载荷（A1：同逻辑调用 + 载荷漂移
//     必须走 host typed conflict——分支可达，不是新 id、不是静默二次调用）。
//   - dialogueHost.runNativeOneShot：conversation businessId `oneshot:${source}:${invocationKey}`；
//     同 id 同 canonical 载荷 → durable replay（零物理 dispatch，committed usage/
//     finishReason 自 native entry 回读）；同 id 异载荷 → typed `/pi one-shot: .*conflict/`
//     零 dispatch；刻意新调用 = 换 invocationKey 或 bump attempt；修复 = attempt 2 +
//     history:[先前 user 轮] → wire users = [...history, user] 恰一次；流式 onDelta →
//     message_update projection deltas；maxOutputTokens → provider wire
//     payload.request.maxTokens（::cap assignment 后缀机制）；tools 恒 []。
//
// fixture：自有 mkdtemp 根 + 自有 WireRecorder——每次物理派发记 wire 事实快照，
// 脚本 responders 耗尽即响亮拒绝后续派发（「零派发」断言的可观测权威 = 计数不增
// 且任何违例派发都会以 fixture 错误暴露，不会静默通过）。

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// dialogueHost → modelsGateway → modelGatewayIpc 会拉起 electron/db 单例；恒经
// createGatewayModels({ gatewayDispatch }) 注入脚本响应。本文件同时 import
// nativeOneShotRouting（消费 resolveModel）——mock 工厂三个导出齐备供两条链共享
//（先例：d5OneShotHost.test.ts / d5OneShotRouting.test.ts）。
vi.mock('../../../main/ipc/modelGatewayIpc', () => ({
  resolveModel: (): never => {
    throw new Error('leafA fixture: resolveModel reached — routing lane not under test');
  },
  handleGenerateText: async (): Promise<never> => {
    throw new Error(
      'leafA fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
  handleGenerateTextStream: async (): Promise<never> => {
    throw new Error(
      'leafA fixture: raw gateway dispatch reached — gatewayDispatch injection missing',
    );
  },
}));

import type { PiNativeOneShotInput, TextGenerationResponse } from '@closure/shared-contracts';
import { deriveOneShotRequestId } from '../../../main/runtime/piDurable/nativeOneShotRouting';
import { openClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import type { ClosureDialogueHost } from '../../../main/runtime/piDurable/dialogueHost';
import { createGatewayModels } from '../../../main/runtime/piDurable/modelsGateway';
import type { GatewayDispatchCall } from '../../../main/runtime/piDurable/modelsGateway';

const KEY_ID = 'leafa-oneshot-key';
const MODEL_ID = 'leafa-oneshot-model';
const USAGE = { promptTokens: 33, completionTokens: 13, totalTokens: 46 } as const;

// ══ 独立 fixture：WireRecorder ══

/** 一次物理派发的 wire 事实快照（messages/tools/maxTokens 投影）。 */
interface WireFacts {
  readonly index: number;
  readonly tools: unknown;
  readonly maxTokens: unknown;
  readonly userTexts: string[];
  readonly systemText: string;
}

type Responder = (call: GatewayDispatchCall) => Promise<TextGenerationResponse>;

class WireRecorder {
  readonly calls: GatewayDispatchCall[] = [];
  readonly wires: WireFacts[] = [];
  private readonly responders: Responder[] = [];

  enqueue(responder: Responder): void {
    this.responders.push(responder);
  }

  /** 惰性响应器：返回固定文本（缺省 stop + 固定 usage）。 */
  reply(text: string, overrides: Partial<TextGenerationResponse> = {}): void {
    this.enqueue(async () => ({
      model: MODEL_ID,
      text,
      finishReason: 'stop' as const,
      usage: { ...USAGE },
      ...overrides,
    }));
  }

  readonly dispatch = async (call: GatewayDispatchCall): Promise<TextGenerationResponse> => {
    const index = this.calls.length;
    this.calls.push(call);
    const request = call.payload.request as {
      tools?: unknown;
      maxTokens?: unknown;
      messages: Array<{ role: string; content: unknown }>;
    };
    this.wires.push({
      index,
      tools: request.tools,
      maxTokens: request.maxTokens,
      userTexts: request.messages.filter((m) => m.role === 'user').map((m) => String(m.content)),
      systemText: request.messages
        .filter((m) => m.role === 'system')
        .map((m) => String(m.content))
        .join('\n'),
    });
    const responder = this.responders.shift();
    if (responder === undefined) {
      throw new Error(
        `leafA fixture: unexpected physical dispatch #${index + 1} (responders exhausted — 零派发断言被违反)`,
      );
    }
    return responder(call);
  };
}

function oneShot(
  projectPath: string,
  userContent: string,
  overrides: Partial<PiNativeOneShotInput> & { invocationKey?: string } = {},
): PiNativeOneShotInput {
  return {
    projectPath,
    source: 'leafa-consumer',
    invocationKey: 'leafa:key-000',
    attempt: 1,
    systemPrompt: '叶子A系统前缀',
    userContent,
    modelRef: { keyId: KEY_ID, modelId: MODEL_ID },
    ...overrides,
  };
}

const root = mkdtempSync(join(tmpdir(), 'mr3-d5-leafA-'));
const openedHosts: ClosureDialogueHost[] = [];

async function openLeafHost(projectPath: string, wire: WireRecorder): Promise<ClosureDialogueHost> {
  const host = await openClosureDialogueHost({
    resolveExternalModel: finiteHttpModelResolver([{ keyId: KEY_ID, modelId: MODEL_ID }]),
    projectPath,
    gateway: createGatewayModels({ gatewayDispatch: wire.dispatch }),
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
    // Windows 负载下 EPERM：尽力清理（piDurable 测试族同款语义）。
  }
});

// ══ 纯函数层：deriveOneShotRequestId（D-PORT-02 修正语义）══

describe('leafA deriveOneShotRequestId — 逻辑身份派生（与载荷无关）', () => {
  it('身份确定性与字面格式：同三元同 id，形如 oneshot:${source}:${invocationKey}#${attempt}', () => {
    const triple = { source: 'leafa-consumer', invocationKey: 'leafa:key-000', attempt: 1 };
    expect(deriveOneShotRequestId(triple)).toBe('oneshot:leafa-consumer:leafa:key-000#1');
    expect(deriveOneShotRequestId(triple)).toBe(deriveOneShotRequestId({ ...triple }));
    // 身份任一分量变化 → id 变化（换 source / 换 key / bump attempt）。
    expect(deriveOneShotRequestId({ ...triple, source: 'leafa-other' })).not.toBe(
      'oneshot:leafa-consumer:leafa:key-000#1',
    );
    expect(deriveOneShotRequestId({ ...triple, invocationKey: 'leafa:key-001' })).not.toBe(
      'oneshot:leafa-consumer:leafa:key-000#1',
    );
    expect(deriveOneShotRequestId({ ...triple, attempt: 2 })).toBe(
      'oneshot:leafa-consumer:leafa:key-000#2',
    );
  });

  it('attempt 归一化：<1 / 非整数 / NaN → #1（不产生漂移 id）；合法整数原样', () => {
    const idOf = (attempt: number): string =>
      deriveOneShotRequestId({ source: 's', invocationKey: 'k', attempt });
    expect(idOf(0)).toBe('oneshot:s:k#1');
    expect(idOf(-2)).toBe('oneshot:s:k#1');
    expect(idOf(1.5)).toBe('oneshot:s:k#1');
    expect(idOf(Number.NaN)).toBe('oneshot:s:k#1');
    expect(idOf(2.0)).toBe('oneshot:s:k#2'); // 2.0 是合法整数（Number.isInteger）
    expect(idOf(4)).toBe('oneshot:s:k#4');
  });
});

// ══ host 层：runNativeOneShot（生产实现 + 脚本化 gatewayDispatch）══

describe('leafA runNativeOneShot — 逻辑身份 / 全量载荷 / 流式 / 修复（独立 fixture）', () => {
  it('首发 wire 形状：恰一次物理派发；tools 恒空；单 user；结果全投影 replayed:false', async () => {
    const projectPath = join(root, 'wire');
    const wire = new WireRecorder();
    const host = await openLeafHost(projectPath, wire);
    wire.reply('叶子A首答');

    const result = await host.ports.runNativeOneShot(oneShot(projectPath, '把设定页蒸馏成条目'));

    expect(wire.calls.length).toBe(1); // 恰一次物理模型调用
    expect(wire.wires[0].tools ?? []).toHaveLength(0); // tools 恒 []（wire 零工具声明）
    expect(wire.wires[0].userTexts).toEqual(['把设定页蒸馏成条目']); // 单轮单发：唯一 user 是本轮输入
    // system 经 provider section 信封平铺（<section name="instructions"> 包裹）——包含即可。
    expect(wire.wires[0].systemText).toContain('叶子A系统前缀');
    expect(result.content).toBe('叶子A首答');
    expect(result.modelRef).toEqual({ keyId: KEY_ID, modelId: MODEL_ID });
    expect(result.replayed).toBe(false);
    expect(result.nativeEntryId).toMatch(/^\d+$/); // native history 证据锚
    expect(result.usage).toEqual({ promptTokens: 33, completionTokens: 13, totalTokens: 46 });
    expect('finishReason' in result).toBe(false); // provider 'stop' → 键缺席
  });

  it('A1 载荷不参与身份：同逻辑调用 + userContent 漂移 → typed conflict 零新派发；conflict 后原载荷 replay 仍成立', async () => {
    const projectPath = join(root, 'conflict');
    const wire = new WireRecorder();
    const host = await openLeafHost(projectPath, wire);
    wire.reply('首答（载荷 A）');
    await host.ports.runNativeOneShot(oneShot(projectPath, '载荷 A'));
    expect(wire.calls.length).toBe(1);

    // 同 source+key+attempt（同 requestId），不同 userContent——逻辑上是同一调用的载荷
    // 漂移：必须 typed 冲突（不是新 id、不是静默覆盖、不是隐式第二次调用）。
    await expect(
      host.ports.runNativeOneShot(oneShot(projectPath, '载荷 B（漂移）')),
    ).rejects.toThrow(/pi one-shot: .*conflict/u);
    expect(wire.calls.length).toBe(1); // 零新派发

    // conflict 拒绝零共享态变更：原 canonical 载荷重发仍是 durable replay——
    // responders 已空，任何违例物理派发都会以 fixture 错误响亮暴露。
    const replay = await host.ports.runNativeOneShot(oneShot(projectPath, '载荷 A'));
    expect(wire.calls.length).toBe(1);
    expect(replay.replayed).toBe(true);
    expect(replay.content).toBe('首答（载荷 A）');
  });

  it('durable replay：同 id 同 canonical 载荷重发 → 零物理派发 + replayed:true + usage/finishReason/nativeEntryId 回读', async () => {
    const projectPath = join(root, 'replay');
    const wire = new WireRecorder();
    const host = await openLeafHost(projectPath, wire);
    wire.reply('落盘定稿答案', { finishReason: 'length' }); // length → 截断权威信号
    const first = await host.ports.runNativeOneShot(oneShot(projectPath, '重放载荷'));
    expect(first.replayed).toBe(false);
    expect(first.finishReason).toBe('length');

    // responders 已空——若重发触发第二次物理派发，dispatch 以 responders exhausted 失败。
    const second = await host.ports.runNativeOneShot(oneShot(projectPath, '重放载荷'));

    expect(wire.calls.length).toBe(1); // 零物理重放（计数不增是权威证据）
    expect(second.replayed).toBe(true); // durable 派生：零 projection 事件 + 已提交 entry
    expect(second.content).toBe(first.content); // native entry 原文回读
    expect(second.usage).toEqual(first.usage); // committed usage 回读不丢
    expect(second.finishReason).toBe('length'); // committed finishReason 回读
    expect(second.nativeEntryId).toBe(first.nativeEntryId);
  });

  it('刻意新调用不塌缩（A1 反面）：换 invocationKey / bump attempt = 各自新派发（新 entry，非 replay）', async () => {
    const projectPath = join(root, 'distinct');
    const wire = new WireRecorder();
    const host = await openLeafHost(projectPath, wire);
    wire.reply('答一');
    wire.reply('答二');
    wire.reply('答三（attempt 2）');

    // 两个刻意独立的同 prompt 调用：不同 invocationKey——不去重、不塌缩。
    const a = await host.ports.runNativeOneShot(
      oneShot(projectPath, '同一个 prompt', { invocationKey: 'leafa:key-a' }),
    );
    const b = await host.ports.runNativeOneShot(
      oneShot(projectPath, '同一个 prompt', { invocationKey: 'leafa:key-b' }),
    );
    expect(wire.calls.length).toBe(2);
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(false);
    expect(a.content).toBe('答一');
    expect(b.content).toBe('答二');
    expect(a.nativeEntryId).not.toBe(b.nativeEntryId);

    // 同 key attempt 递增 = 同 conversation 新子调用（repair/escalate 语义，同累计预算
    // 谱系）——新派发、非 replay。
    const c = await host.ports.runNativeOneShot(
      oneShot(projectPath, '同一个 prompt', { invocationKey: 'leafa:key-a', attempt: 2 }),
    );
    expect(wire.calls.length).toBe(3);
    expect(c.replayed).toBe(false);
    expect(c.content).toBe('答三（attempt 2）');
    // host 行为与身份派生单源同构：换 key / bump attempt 产生不同 requestId。
    expect(
      deriveOneShotRequestId({
        source: 'leafa-consumer',
        invocationKey: 'leafa:key-a',
        attempt: 1,
      }),
    ).not.toBe(
      deriveOneShotRequestId({
        source: 'leafa-consumer',
        invocationKey: 'leafa:key-b',
        attempt: 1,
      }),
    );
    expect(
      deriveOneShotRequestId({
        source: 'leafa-consumer',
        invocationKey: 'leafa:key-a',
        attempt: 2,
      }),
    ).not.toBe(
      deriveOneShotRequestId({
        source: 'leafa-consumer',
        invocationKey: 'leafa:key-a',
        attempt: 1,
      }),
    );
  });

  it('修复 history 恰一次：attempt 2 + history=[先前 user 轮] → wire users = [...history, user]，已提交轮不重复 seed', async () => {
    const projectPath = join(root, 'repair');
    const wire = new WireRecorder();
    const host = await openLeafHost(projectPath, wire);
    wire.reply('第一版');
    wire.reply('修复版');

    // attempt 1：普通单发（user A 提交进 native 会话）。
    await host.ports.runNativeOneShot(oneShot(projectPath, '初稿指令'));
    expect(wire.wires[0].userTexts).toEqual(['初稿指令']);

    // attempt 2（repair）：全量先序载荷 history=[user A] + user=修复指令——A 已提交，
    // seedHistoryIfMissing 跳过 → wire 上 A 恰一次，末条 user 是本轮输入。
    const repaired = await host.ports.runNativeOneShot(
      oneShot(projectPath, '按审稿意见修复', {
        attempt: 2,
        history: [{ role: 'user', content: '初稿指令' }],
      }),
    );
    expect(wire.calls.length).toBe(2);
    expect(repaired.replayed).toBe(false);
    expect(repaired.content).toBe('修复版');
    expect(wire.wires[1].userTexts).toEqual(['初稿指令', '按审稿意见修复']);
  });

  it('流式 delta 直通：delta 间隔 200ms > 100ms 节流窗 → ≥1 个 message_update delta，每个是最终全文子串', async () => {
    const projectPath = join(root, 'stream');
    const wire = new WireRecorder();
    const host = await openLeafHost(projectPath, wire);
    const sleep = (ms: number): Promise<void> =>
      new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
    wire.enqueue(async (call) => {
      // 两段流式 delta，间隔 > pi 100ms partial 节流窗，强制 partial 提交（节流窗内
      // 背靠背 delta 会合并且不产生 message_update 帧）。
      call.onDelta?.({ type: 'text', delta: '流式首段' });
      await sleep(200);
      call.onDelta?.({ type: 'text', delta: '流式次段' });
      await sleep(200);
      return {
        model: MODEL_ID,
        text: '流式首段流式次段',
        finishReason: 'stop',
        usage: { ...USAGE },
      };
    });

    const deltas: string[] = [];
    const result = await host.ports.runNativeOneShot(
      oneShot(projectPath, '流式生成', { onDelta: (text) => deltas.push(text) }),
    );
    // 节流合并下 partial 帧数/切分不固定：≥1 帧真增量到达即证明共享 native 接纳上的
    // delta 直通；每帧都必须是定稿全文的真实子串。
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    const full = '流式首段流式次段';
    for (const delta of deltas) {
      expect(delta.length).toBeGreaterThan(0);
      expect(full).toContain(delta);
    }
    expect(result.content).toBe(full);
    expect(result.replayed).toBe(false);
  });

  it('::cap 上 wire：maxOutputTokens → provider wire payload.request.maxTokens（两档 cap 各自隔离不互踩）', async () => {
    const projectPath = join(root, 'cap');
    const wire = new WireRecorder();
    const host = await openLeafHost(projectPath, wire);
    wire.reply('带上限答案一');
    wire.reply('带上限答案二');

    const a = await host.ports.runNativeOneShot(
      oneShot(projectPath, '受限生成一', { invocationKey: 'leafa:cap-a', maxOutputTokens: 2048 }),
    );
    expect(wire.calls.length).toBe(1);
    expect(wire.wires[0].maxTokens).toBe(2048); // 调用方上限上 wire，不被 catalog 上界顶替

    // 不同调用不同上限：::cap assignment provider 各自隔离——第二档不被第一档污染。
    const b = await host.ports.runNativeOneShot(
      oneShot(projectPath, '受限生成二', { invocationKey: 'leafa:cap-b', maxOutputTokens: 512 }),
    );
    expect(wire.calls.length).toBe(2);
    expect(wire.wires[1].maxTokens).toBe(512);
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(false);
  });
});
