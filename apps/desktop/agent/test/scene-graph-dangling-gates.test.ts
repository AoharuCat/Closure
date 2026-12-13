import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { ToolContext } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// task 09-23-e9-followup-fixes W2 战线 C：scene_graph_update 悬空对账包装测试
// （mirror outline-quality-gates.test.ts 形态）。测四层：
// 1. attachSceneDanglingGates 纯函数：空悬空零开销原样 / 有悬空 output 追加 + metadata 键 +
//    原 result 不 mutate + 议题形态（severity/code/targets/refId/ownerHint）。
// 2. registry 接线：mock ExecuteToolFn（按 toolId 路由——scene_graph_update envelope/applied +
//    info_release_map_read/query_promise/scene_graph_read 现值）跑注册后的 scene_graph_update
//    工具本体——检测吃**投影后 graph**（envelope/applied 自带 data，非盘上现值）+ 全对上零
//    Warn + 剩余悬空贴 gates + CR-8 失败形直返（零读通道调用）。
// 3. 读通道 graceful：info_release_map_read 抛错 → 跳过该 field 不阻断主路径。
// 4. autoApply applied:true 成功形同样贴 gates（Director atomic-edit 直落路径也该看见悬空）。
// ─────────────────────────────────────────────────────────────────────────────

import {
  attachSceneDanglingGates,
  sceneGraphUpdateWithDanglingGates,
  type SceneDanglingGateIssue,
} from '../src/tool/scene-graph-dangling-gates';
import { formatDanglingRefsList, noteSnippet } from '../src/tool/dangling-scene-refs';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import { setExecuteToolFn } from '../src/tool/remote';
import type { DanglingSceneRef } from '@closure/shared-contracts';

registerBuiltinTools();

/** 检测输入 fixture：两条悬空（info_release + promise beat 各一）。 */
const DANGLING_ITEMS: DanglingSceneRef[] = [
  {
    field: 'info_release_map',
    refId: 'courtyard-confession',
    ownerHint: 'ir-1',
    note: '提前透露身世',
  },
  { field: 'promise_ledger', refId: 'gate-duel', ownerHint: 'p1::gate-duel' },
];

/** shell sceneGraphUpdateHandler 返回形态的基线 envelope（mirror 真实 metadata 形状）。 */
function baselineEnvelope(projectedGraph: unknown) {
  return {
    title: 'scene_graph_update',
    output:
      '场景结构更新已备好：3 场、2 边、1 线。请在补丁面板审阅——确认后写入项目设定（审阅时会对暂存的结构跑校验）。',
    metadata: {
      type: 'field_patch',
      field: 'scene_graph',
      action: 'set',
      data: projectedGraph,
    },
  };
}

/** 投影后 graph：含真场景 s1/s2（占位 id 不在其中）。 */
const PROJECTED_GRAPH = {
  nodes: [
    { id: 's1', lineTags: [], storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
    { id: 's2', lineTags: [], storyTime: 1, presentationOrder: { chapter: 0, pos: 1 } },
  ],
  edges: [],
  lines: [],
};

describe('attachSceneDanglingGates（tool result 挂 warn，不阻断）', () => {
  it('空悬空 → 原样返回（同一引用，零开销快路径）', () => {
    const result = baselineEnvelope(PROJECTED_GRAPH);
    expect(attachSceneDanglingGates(result, [])).toBe(result);
  });

  it('有悬空 → output 追加警示段（原 output 保留 + 占位 id 清单 + 承接建议），metadata 附加 qualityGateIssues 且 envelope 本体字段不动', () => {
    const result = baselineEnvelope(PROJECTED_GRAPH);
    const enriched = attachSceneDanglingGates(result, DANGLING_ITEMS);
    expect(enriched).not.toBe(result);
    expect(enriched.output.startsWith(result.output)).toBe(true);
    expect(enriched.metadata).toMatchObject({
      type: 'field_patch',
      field: 'scene_graph',
      action: 'set',
      data: PROJECTED_GRAPH,
    });
    // 警示段：人话 + 占位 id 清单 + 建议（不拒不阻断语义在文案里说清）。
    expect(enriched.output).toContain('悬空引用提示');
    expect(enriched.output).toContain('不阻断');
    // CR-1（三层 CR）：审阅提示按成功形分叉——envelope 形真呈人审。
    expect(enriched.output).toContain('本次改动会呈给作者审阅');
    expect(enriched.output).toContain('2 条引用未对上');
    expect(enriched.output).toContain('courtyard-confession');
    expect(enriched.output).toContain('gate-duel');
    expect(enriched.output).toContain('承接对账');
    expect(enriched.output).toContain('remove_beat + add_beat');
    const issues = (enriched.metadata as { qualityGateIssues?: SceneDanglingGateIssue[] })
      .qualityGateIssues;
    expect(issues).toHaveLength(2);
    expect(issues!.map((i) => i.code)).toEqual(['dangling_scene_ref', 'dangling_scene_ref']);
    expect(issues!.map((i) => i.refId)).toEqual(['courtyard-confession', 'gate-duel']);
    expect(issues!.map((i) => i.ownerHint)).toEqual(['ir-1', 'p1::gate-duel']);
    expect(issues![0]!.targets).toEqual([{ kind: 'field', id: 'info_release_map' }]);
    expect(issues![1]!.targets).toEqual([{ kind: 'field', id: 'promise_ledger' }]);
  });

  it('议题形态 severity 恒 warning + 叙事语言 message/suggestion（mirror SceneGraphIssue 风格）', () => {
    const enriched = attachSceneDanglingGates(baselineEnvelope(PROJECTED_GRAPH), DANGLING_ITEMS);
    const issues = (enriched.metadata as { qualityGateIssues?: SceneDanglingGateIssue[] })
      .qualityGateIssues!;
    for (const issue of issues) {
      expect(issue.severity).toBe('warning');
      expect(issue.message.length).toBeGreaterThan(10);
      expect(issue.suggestion.length).toBeGreaterThan(10);
    }
  });

  it('原 result 不被 mutate（浅拷贝追加）', () => {
    const result = baselineEnvelope(PROJECTED_GRAPH);
    const snapshot = JSON.stringify(result);
    attachSceneDanglingGates(result, DANGLING_ITEMS);
    expect(JSON.stringify(result)).toBe(snapshot);
  });
});

describe('registry 接线（scene_graph_update 包装工具本体，mock ExecuteToolFn）', () => {
  let remoteExecute: ReturnType<typeof vi.fn>;
  const ctx: ToolContext = {
    sessionId: 'leader-1',
    projectPath: 'C:/tmp/dangling-gates',
    abort: new AbortController().signal,
  };

  beforeEach(() => {
    remoteExecute = vi.fn();
    setExecuteToolFn(remoteExecute);
  });

  afterEach(() => {
    // CR-24 测试卫生：注入/还原配对——残留 stub 会跨 describe 泄漏成假执行环境。
    setExecuteToolFn(undefined);
    vi.clearAllMocks();
  });

  /**
   * 按 toolId 路由的 mock：scene_graph_update → 回 envelope/applied 形；
   * info_release_map_read / query_promise → 现值 JSON；scene_graph_read → 盘上现值
   * （刻意与投影 graph 不同——检测必须吃 envelope data，不吃盘上现值）。
   */
  function routeRemote(
    updateResult: Record<string, unknown>,
    reads?: {
      infoRelease?: unknown;
      promiseLedger?: unknown;
      diskGraph?: unknown;
    },
  ) {
    remoteExecute.mockImplementation(async (toolId: string) => {
      if (toolId === 'scene_graph_update') return updateResult;
      if (toolId === 'info_release_map_read') {
        return {
          title: 'info_release_map_read',
          output: JSON.stringify({ entries: reads?.infoRelease ?? [] }, null, 2),
        };
      }
      if (toolId === 'query_promise') {
        return {
          title: 'query_promise',
          output: JSON.stringify({ promises: [], beats: reads?.promiseLedger ?? [] }, null, 2),
        };
      }
      if (toolId === 'scene_graph_read') {
        return {
          title: 'scene_graph_read',
          output: JSON.stringify(reads?.diskGraph ?? { nodes: [], edges: [], lines: [] }, null, 2),
        };
      }
      return { title: toolId, output: `${toolId} executed` };
    });
  }

  const ACTIONS = {
    actions: [
      {
        op: 'add_scene',
        scene: {
          id: 's2',
          title: '对峙',
          lineTags: [],
          storyTime: 1,
          presentationOrder: { chapter: 0, pos: 1 },
        },
      },
    ],
  };

  it('全对上：shell envelope 原样透传（output 逐字 + metadata 无 qualityGateIssues 键）', async () => {
    routeRemote(baselineEnvelope(PROJECTED_GRAPH), {
      infoRelease: [{ id: 'ir-1', sceneRef: 's1' }],
      promiseLedger: [{ id: 'p1::s1', promiseId: 'p1', sceneRef: 's1', kind: 'plant' }],
    });

    const result = await registry.get('scene_graph_update')!.execute(ACTIONS, ctx);

    // 转发契约：update 调用同 toolId + 参数原样；三读通道各一跳。
    const updateCall = remoteExecute.mock.calls.find((c) => c[0] === 'scene_graph_update')!;
    expect(updateCall![1]).toEqual(ACTIONS);
    const readIds = remoteExecute.mock.calls
      .map((c) => c[0])
      .filter((id) => id !== 'scene_graph_update');
    expect(readIds.sort()).toEqual(['info_release_map_read', 'query_promise', 'scene_graph_read']);

    expect(result.output).toBe(baselineEnvelope(PROJECTED_GRAPH).output);
    expect('qualityGateIssues' in (result.metadata ?? {})).toBe(false);
  });

  it('剩余悬空：Warn 追加 + metadata.qualityGateIssues（检测吃投影 graph——envelope data 含新建场时，指向它的引用不算悬空）', async () => {
    // 占位「s2」由本次 add_scene 落成真场景（投影 graph 含 s2）→ 不悬空；
    // 「courtyard-confession」仍无对应 → 悬空。盘上现值（diskGraph）刻意没有 s2——
    // 若检测误吃盘上现值，s2 会被假报悬空（CR-7 投影语义锚）。
    routeRemote(baselineEnvelope(PROJECTED_GRAPH), {
      infoRelease: [
        { id: 'ir-1', sceneRef: 's2' },
        { id: 'ir-2', sceneRef: 'courtyard-confession', notes: '提前透露身世' },
      ],
      promiseLedger: [],
      diskGraph: {
        nodes: [
          { id: 's1', lineTags: [], storyTime: 0, presentationOrder: { chapter: 0, pos: 0 } },
        ],
        edges: [],
        lines: [],
      },
    });

    const result = await registry.get('scene_graph_update')!.execute(ACTIONS, ctx);

    const issues = (result.metadata as { qualityGateIssues?: SceneDanglingGateIssue[] })
      .qualityGateIssues;
    expect(issues).toHaveLength(1);
    expect(issues![0]).toMatchObject({
      code: 'dangling_scene_ref',
      refId: 'courtyard-confession',
      ownerHint: 'ir-2',
    });
    expect(result.output).toContain('1 条引用未对上');
    expect(result.output).toContain('courtyard-confession');
    expect(result.output).not.toContain('「s2」');
  });

  it('CR-8：error/失败形结果（无 field_patch/applied metadata）直返——不贴 gates 且零读通道调用', async () => {
    const failed: Record<string, unknown> = {
      title: 'scene_graph_update',
      output: '场景结构更新被拒：操作格式无效（demo）',
      metadata: { type: 'error', message: 'demo' },
    };
    routeRemote(failed);

    const result = await registry.get('scene_graph_update')!.execute(ACTIONS, ctx);

    expect(result as unknown as Record<string, unknown>).toBe(failed);
    expect(remoteExecute).toHaveBeenCalledTimes(1);
    expect(remoteExecute.mock.calls[0]![0]).toBe('scene_graph_update');
    expect('qualityGateIssues' in ((result.metadata as Record<string, unknown>) ?? {})).toBe(false);
  });

  it('autoApply applied:true 成功形（Director atomic-edit 直落）同样贴 gates', async () => {
    const applied = {
      title: 'scene_graph_update',
      output: '场景结构已生效（1 场、0 边、0 线，已写入项目设定）。',
      metadata: {
        ok: true,
        applied: true,
        data: PROJECTED_GRAPH,
        sceneCount: 1,
        edgeCount: 0,
        lineCount: 0,
      },
    };
    routeRemote(applied, {
      infoRelease: [{ id: 'ir-1', sceneRef: 'ghost-scene' }],
      promiseLedger: [],
    });

    const result = await registry
      .get('scene_graph_update')!
      .execute({ ...ACTIONS, autoApply: true }, ctx);

    const issues = (result.metadata as { qualityGateIssues?: SceneDanglingGateIssue[] })
      .qualityGateIssues;
    expect(issues).toHaveLength(1);
    expect(issues![0]!.refId).toBe('ghost-scene');
    expect(result.output).toContain('悬空引用提示');
    // CR-1（三层 CR）：applied 直落已写盘——文案须说「已直接落盘」，不得假承诺「呈给作者审阅」。
    expect(result.output).toContain('已直接落盘');
    expect(result.output).not.toContain('呈给作者审阅');
  });

  it('autoApply no_change（applied:false）不贴 gates', async () => {
    const noChange = {
      title: 'scene_graph_update',
      output: '场景结构无变化（空操作），未落盘、未更新版本号。',
      metadata: { ok: true, applied: false, reason: 'no_change' },
    };
    routeRemote(noChange);

    const result = await registry.get('scene_graph_update')!.execute(ACTIONS, ctx);

    expect(result as unknown as Record<string, unknown>).toBe(noChange);
    expect(remoteExecute).toHaveBeenCalledTimes(1);
  });

  it('读通道 graceful：info_release_map_read 抛错 → 跳过该 field，promise 悬空照报不阻断', async () => {
    remoteExecute.mockImplementation(async (toolId: string) => {
      if (toolId === 'scene_graph_update') return baselineEnvelope(PROJECTED_GRAPH);
      if (toolId === 'info_release_map_read') throw new Error('read channel down');
      if (toolId === 'query_promise') {
        return {
          title: 'query_promise',
          output: JSON.stringify(
            {
              promises: [],
              beats: [{ id: 'b1', promiseId: 'p1', sceneRef: 'nowhere', kind: 'plant' }],
            },
            null,
            2,
          ),
        };
      }
      return { title: toolId, output: JSON.stringify({ nodes: [], edges: [], lines: [] }) };
    });

    const result = await registry.get('scene_graph_update')!.execute(ACTIONS, ctx);

    const issues = (result.metadata as { qualityGateIssues?: SceneDanglingGateIssue[] })
      .qualityGateIssues;
    expect(issues).toHaveLength(1);
    expect(issues![0]!.targets).toEqual([{ kind: 'field', id: 'promise_ledger' }]);
  });

  it('读通道全空（fresh 项目零方法论产物）→ 零 Warn', async () => {
    routeRemote(baselineEnvelope(PROJECTED_GRAPH), { infoRelease: [], promiseLedger: [] });

    const result = await registry.get('scene_graph_update')!.execute(ACTIONS, ctx);

    expect('qualityGateIssues' in (result.metadata ?? {})).toBe(false);
    expect(result.output).toBe(baselineEnvelope(PROJECTED_GRAPH).output);
  });

  it('注册面：id/description 不变（包装不改工具表面——桥面策展按 id 对拍不受影响）', () => {
    const tool = registry.get('scene_graph_update')!;
    expect(tool.id).toBe('scene_graph_update');
    expect(tool.description).toContain('Apply bounded edits to the scene-graph');
    expect(tool.parameters.safeParse(ACTIONS).success).toBe(true);
    expect(tool.parameters.safeParse({ actions: 'not-an-array' }).success).toBe(false);
  });

  it('sceneGraphUpdateWithDanglingGates 工厂转发语义：注入 fn 抛错时原样穿透（包装不吞错）', async () => {
    setExecuteToolFn(async () => {
      throw new Error('shell unreachable');
    });
    const tool = sceneGraphUpdateWithDanglingGates({
      id: 'scene_graph_update',
      description: 'test',
      parameters: z.object({ actions: z.unknown() }),
    });
    await expect(tool.execute(ACTIONS, ctx)).rejects.toThrow('shell unreachable');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// dangling-scene-refs 共用 helper 的 CR-5/CR-6 守门（noteSnippet 被 gates 段复用，helper
// 修在单源处两消费者自动受益——本块直接钉单源行为）：
// 1. CR-5 代理对切安全：noteSnippet 60 字符切点 / formatDanglingRefsList 20000 cap 切点
//    落在 emoji（增补字符 = 2 个 UTF-16 码元）中间时回退一位，不产孤立代理项进 payload。
// 2. CR-6 截断文案同源：文案里的数字与实际切片上限一致（模板字面量从常量构建——
//    改常量文案自动跟随；退回硬编码字面量再改常量即红）。
// ─────────────────────────────────────────────────────────────────────────────

/** 扫孤立代理项：高代理（0xD800-0xDBFF）后未紧跟低代理（0xDC00-0xDFFF），或无前伴的低代理。 */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
    }
    if (c >= 0xdc00 && c <= 0xdfff) {
      const prev = i > 0 ? s.charCodeAt(i - 1) : 0;
      if (prev < 0xd800 || prev > 0xdbff) return true;
    }
  }
  return false;
}

describe('dangling-scene-refs 共用 helper（CR-5 代理对切安全 / CR-6 截断文案同源）', () => {
  it('CR-5：noteSnippet 60 字符切点落在 emoji 代理对中间时回退一位（不产孤立代理项）', () => {
    // 59 ASCII + emoji（占 59-60 两码元）+ 尾巴：旧实现 slice(0,60) 恰好腰斩 emoji。
    const snippet = noteSnippet(`${'N'.repeat(59)}😀tail`);
    expect(snippet).not.toBe('');
    expect(hasLoneSurrogate(snippet)).toBe(false);
    // 60 上限语义不变（59 ASCII 让位整体 emoji + 省略号收尾）。
    expect(snippet.startsWith(`（${'N'.repeat(59)}…）`)).toBe(true);
  });

  it('CR-5：formatDanglingRefsList cap 切点落在 emoji 代理对中间时回退一位', () => {
    const emoji = '😀';
    // 自校准：先渲染未截断基线拿到 emoji 在最终文本中的索引，再补长 refId 把 emoji 高代理
    // 精确推到 cap 切点前一位（切点腰斩 emoji 的最坏位置），不随行文案措辞漂移。
    const probe = formatDanglingRefsList([
      { field: 'info_release_map', refId: 'R', ownerHint: 'o', note: emoji + 'N'.repeat(59) },
    ]);
    expect(probe).not.toContain('已截断');
    const emojiAt = probe.indexOf(emoji);
    const padded = formatDanglingRefsList([
      {
        field: 'info_release_map',
        refId: `R${'R'.repeat(19999 - emojiAt)}`,
        ownerHint: 'o',
        note: emoji + 'N'.repeat(59),
      },
    ]);
    expect(padded).toContain('已截断');
    expect(hasLoneSurrogate(padded)).toBe(false);
  });

  it('CR-6：截断文案的数字与实际保留长度同源（模板字面量从常量构建，改常量不漂移）', () => {
    // 全 ASCII 单条目超长 → 实际保留长度 = cap（无代理对回退干扰）；单行条目行内无换行，
    // 首个 '\n' 即截断文案起点 = 实际保留长度，与文案数字必须相等。
    const allAscii = formatDanglingRefsList([
      { field: 'info_release_map', refId: 'R'.repeat(25000), ownerHint: 'o' },
    ]);
    expect(allAscii).toContain('已截断');
    const m = allAscii.match(/仅保留前 (\d+) 字符/);
    expect(m).not.toBeNull();
    const kept = allAscii.indexOf('\n');
    expect(kept).toBeGreaterThan(0);
    expect(Number(m![1])).toBe(kept);
  });
});
