import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { registry } from '../src/tool/registry';
import { registerBuiltinTools } from '../src/tool/builtin';
import type { GenerateFn } from '../src/nodes/llm-node';
import type { SessionMessage, ToolDefinition } from '../src/types';
import {
  AgyBridgeConsentRequiredError,
  BRIDGE_TOOL_FACE,
  BRIDGE_TOOL_FACE_EXCLUSIONS,
  BRIDGE_TOOL_FACE_PARITY,
  BRIDGE_TOOL_FACE_TIER1,
  BRIDGE_TOOL_FACE_TIER2,
  __clearBridgeSeamsForTest,
  buildBridgeFaceEntries,
  bridgeFaceToolIds,
  resolveAgyBridgeDialogueLane,
  runBridgeExecutor,
  sessionMessagesToWire,
  setAgyBridgeModeResolver,
  setBridgeTurnFn,
  type BridgeDynamicFaceState,
  type BridgeFaceEntry,
  type BridgeTurnOutcome,
  type BridgeTurnRequest,
} from '../src/agent/bridgeExecutor';
// G5 W1 值等价对拍：期望侧直接展开 filterToolsForPolicy（与被测 state 封包解构对拍——
// state 解构漏键/错接键即红）。
import { filterToolsForPolicy } from '../src/runtime/toolPolicy';
import { rmBestEffort } from './rmBestEffort';

// ── 子4 W4：dialogue 桥车道 executor 测试（fake seam——零真 agy / 零 shell 依赖）──
//
// 覆盖面（implement.md W4）：面策展 ∩ policy / 持久化映射同构（与 runLoop 产物 shape
// 对拍）/ kind 盖章（aborted_partial 落盘门）/ 降级路径 / 类型化征询 / 相位事件与通知 /
// wire 映射。车道级集成（streamMessage 分支接线）见文末 describe（mirror
// runtime.laneWiring.test.ts 的 runtime 级 fake generate 形态）。

function makeTool(id: string, extra: Partial<ToolDefinition> = {}): ToolDefinition {
  return {
    id,
    description: `工具 ${id} 描述。`,
    parameters: z.object({ q: z.string().optional() }),
    execute: async () => ({ title: id, output: 'ok' }),
    ...extra,
  };
}

/** 全量工具 fixture：桥面内（Tier1/Tier2/对等扩面各取样）。 */
function fullTools(): ToolDefinition[] {
  return [
    makeTool('present_result'),
    makeTool('write_chapter'),
    makeTool('recall_story'), // Tier 1 统一只读门面
    makeTool('outline_update'), // Tier 2 diff
    makeTool('memory_update'), // Tier 2 write
    makeTool('spawn_agent'), // 本地工具（W2 对等入面——经进程内执行器执行）
    makeTool('read_chapters'), // Tier 1 统一只读门面
    makeTool('inspect_world'), // Tier 1 统一只读门面
    makeTool('inspect_plot'), // Tier 1 统一只读门面
  ];
}

function makeOutcome(overrides: Partial<BridgeTurnOutcome> = {}): BridgeTurnOutcome {
  return {
    text: '终文。',
    usage: undefined,
    presentResultCalled: false,
    presentResultAwaiting: undefined,
    sentBack: false,
    secondPassMissedPresentResult: false,
    stallNudged: false,
    mcpSoftDenied: false,
    bridgeToolCalls: 0,
    ...overrides,
  };
}

afterEach(() => {
  __clearBridgeSeamsForTest();
});

describe('面策展（W2 对等反转：registry 全集 − 排除表）', () => {
  beforeEach(() => {
    registry.__clearForTest();
  });

  it('策展常量：Tier1 + Tier2 + 对等扩面 = 全量（长度结构化对拍——CR-09-25-…-9 参数化，registry 扩面免改此断言），零重复（F-501 起排除表清空 = registry 全集入面）', () => {
    expect(BRIDGE_TOOL_FACE).toHaveLength(
      BRIDGE_TOOL_FACE_TIER1.length +
        BRIDGE_TOOL_FACE_TIER2.length +
        BRIDGE_TOOL_FACE_PARITY.length,
    );
    expect(new Set(BRIDGE_TOOL_FACE).size).toBe(BRIDGE_TOOL_FACE.length);
    expect([
      ...BRIDGE_TOOL_FACE_TIER1,
      ...BRIDGE_TOOL_FACE_TIER2,
      ...BRIDGE_TOOL_FACE_PARITY,
    ]).toEqual([...BRIDGE_TOOL_FACE]);
    // Tier1 锚点（Wave 6 六大统一只读门面 + 核心收尾/写章/研究件）。
    for (const id of [
      'present_result',
      'write_chapter',
      'recall_story',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
      'inspect_atlas',
      'search_craft',
      'web_search',
      'wiki_search',
    ]) {
      expect(BRIDGE_TOOL_FACE_TIER1).toContain(id);
    }
    // Tier2 diff 家族（W5 入面）。
    for (const id of [
      'outline_update',
      'memory_update',
      'setting_md_update',
      'asset_cards_update',
    ]) {
      expect(BRIDGE_TOOL_FACE_TIER2).toContain(id);
    }
    // 对等扩面锚点（W2 + W3A）：代理写/研究/同步件 + 本地外派/批量件 + W3A 新工具。
    for (const id of [
      'write_file',
      'chapter_write',
      'git_commit',
      'story_sync_apply',
      'request_style_input',
      'wiki_read',
      'web_fetch',
      'creative_brief_update',
      'growth_curve_update',
      'discover_tools',
      'draw_variants',
      'safe_entity_rename',
      'sync_chapter_state',
      'review_existing_chapter',
      'relationship_graph_apply',
    ]) {
      expect(BRIDGE_TOOL_FACE_PARITY).toContain(id);
    }
    for (const id of [
      'spawn_agent',
      'start_batch',
      'batch_status',
      'end_batch',
      'set_participation_gear',
      'dispatch_researcher',
      'dispatch_story_planner',
      'dispatch_episode_planner',
      'dispatch_style_analyzer',
    ]) {
      expect(BRIDGE_TOOL_FACE_PARITY).toContain(id);
    }
    // F-501：方法论回路件 + skill 族 + 议会派发件全部归位（对拍锚——排除表用例钉负向面）。
    for (const id of [
      'ask_author',
      'end_methodology',
      'skill',
      'skill_resource_list',
      'skill_resource_read',
      'dispatch_council_member',
    ]) {
      expect(BRIDGE_TOOL_FACE_PARITY).toContain(id);
    }
  });

  it('漂移护栏：BRIDGE_TOOL_FACE = registerBuiltinTools 全注册 id 集 − 排除表（集合对拍）', () => {
    registerBuiltinTools();
    const expected = new Set(
      registry
        .all()
        .map((t) => t.id)
        .filter((id) => !BRIDGE_TOOL_FACE_EXCLUSIONS.includes(id)),
    );
    expect(new Set(BRIDGE_TOOL_FACE)).toEqual(expected);
    // F-501（2026-09-25）：排除表清空 = 桥面与 HTTP 车道 registry 全集对等收官。六件前
    // 排除项的决议档案在 bridgeExecutor.BRIDGE_TOOL_FACE_EXCLUSIONS 注释（skill 三件：
    // 本地分派路径无 confirm/同名 handler 缺口；ask_author/end_methodology：提问通道经
    // SkillExecutorRef.questionChannel 接线 + kind 门控；dispatch_council_member：协议段经
    // buildMainRunConfig 达桥 + creationMode 透传）。新增排除必须先回填文档化理由。
    expect([...BRIDGE_TOOL_FACE_EXCLUSIONS]).toEqual([]);
    for (const id of BRIDGE_TOOL_FACE_EXCLUSIONS) {
      expect(BRIDGE_TOOL_FACE).not.toContain(id);
    }
  });

  it('CR-8 schema 转换覆盖：真实注册面全量 inputSchema 有效（本地件 zod→JSON Schema 上线；计数结构化对拍——CR-09-25-…-9 参数化）', () => {
    registry.__clearForTest();
    registerBuiltinTools();
    const total = registry.all().length;
    // 基线（execution 档、无 activeSkill/creationMode）：可见性门剔出恰 3 件（end_methodology
    // 反向过滤 + 议会/工作台规划件 creationMode 门），其余全量上面。
    const baseIds = bridgeFaceToolIds(registry.all(), { sessionMode: 'execution' });
    expect(total - baseIds.length).toBe(3);
    const entries = buildBridgeFaceEntries(registry.all(), { sessionMode: 'execution' });
    expect(entries).toHaveLength(baseIds.length);
    expect(new Set(entries.map((e) => e.name))).toEqual(new Set(baseIds));
    for (const entry of entries) {
      expect(entry.inputSchema).toBeTypeOf('object');
      expect((entry.inputSchema as { type?: unknown }).type).toBe('object');
    }
    // F-501：kind+creationMode 门开 → registry 全集上线（schema 转换对全量面对拍）。
    const fullEntries = buildBridgeFaceEntries(registry.all(), {
      sessionMode: 'execution',
      activeSkill: { kind: 'methodology' },
      creationMode: true,
    });
    expect(fullEntries).toHaveLength(total);
    for (const name of [
      'ask_author',
      'end_methodology',
      'skill',
      'skill_resource_read',
      'dispatch_council_member',
    ]) {
      expect(fullEntries.some((e) => e.name === name)).toBe(true);
    }
    for (const entry of fullEntries) {
      expect(entry.inputSchema).toBeTypeOf('object');
      expect((entry.inputSchema as { type?: unknown }).type).toBe('object');
    }
    // 本地件抽查（转换此前只被代理件 schema 生产消费过——20 本地件首次上面）：
    // write_chapter / dispatch_story_planner / spawn_agent / present_result 属性面在场
    //（枚举/必填位不因转换丢壳）。
    for (const name of [
      'write_chapter',
      'dispatch_story_planner',
      'spawn_agent',
      'present_result',
    ]) {
      const entry = entries.find((e) => e.name === name);
      expect(entry, name).toBeDefined();
      const props = (entry!.inputSchema as { properties?: unknown }).properties;
      expect(props, name).toBeTypeOf('object');
    }
  });

  it('bridgeFaceToolIds：面 ∩ policy——execution 与 auto 档对等放行 write/diff；readonly/discussion/suggest 档 fail-closed 只留 read 类', () => {
    const tools = fullTools();
    // 五态权限不变量（creation-loop-and-tools-contract §2.2）：readonly/discussion/suggest 禁止直写；execution 与 auto 对等放行。
    for (const nonExecMode of ['readonly', 'discussion', 'suggest'] as const) {
      const ids = bridgeFaceToolIds(tools, { sessionMode: nonExecMode });
      expect(ids).toEqual([
        'present_result',
        'write_chapter',
        'recall_story',
        'read_chapters',
        'inspect_world',
        'inspect_plot',
        'spawn_agent',
      ]);
      expect(ids).not.toContain('outline_update');
      expect(ids).not.toContain('memory_update');
    }
    // execution 与 auto 档对等全量放行（含 diff 家族 outline_update 与 write 家族 memory_update）。
    for (const execMode of ['execution', 'auto'] as const) {
      expect(bridgeFaceToolIds(tools, { sessionMode: execMode })).toEqual([
        'present_result',
        'write_chapter',
        'recall_story',
        'read_chapters',
        'inspect_world',
        'inspect_plot',
        'outline_update',
        'memory_update',
        'spawn_agent',
      ]);
    }
    // F-501：skill 族入面（本地分派路径无 confirm 缺口——决议档案见排除表注释）。
    // CR-09-25-…-9：skill_resource_read / skill_resource_list 此前只进输入未断言——三件
    // 全档可见 + 收窄期 ACTIVE_SKILL_SYSTEM_TOOLS 豁免在位，逐件断言。
    const skillFamilyTools = [
      ...tools,
      makeTool('skill'),
      makeTool('skill_resource_list'),
      makeTool('skill_resource_read'),
    ];
    for (const mode of ['readonly', 'suggest', 'auto', 'execution'] as const) {
      const ids = bridgeFaceToolIds(skillFamilyTools, { sessionMode: mode });
      expect(ids).toContain('skill');
      expect(ids).toContain('skill_resource_list');
      expect(ids).toContain('skill_resource_read');
    }
    const narrowedIds = bridgeFaceToolIds(skillFamilyTools, {
      sessionMode: 'execution',
      activeSkill: { allowedTools: ['recall_story'] },
    });
    expect(narrowedIds).toContain('skill');
    expect(narrowedIds).toContain('skill_resource_list');
    expect(narrowedIds).toContain('skill_resource_read');
  });

  it('可见性门（F-501 对等）：end_methodology 按 activeSkillKind 门控、ask_author 常规可读可用、议会件按 creationMode 门控、allowedTools 收窄同源', () => {
    const tools = [
      ...fullTools(),
      makeTool('ask_author'),
      makeTool('end_methodology'),
      makeTool('skill'),
      makeTool('dispatch_council_member'),
      makeTool('recall_story'), // 重复 id 无碍——面按集合对拍
    ];
    // 无 activeSkill（普通对话）→ ask_author 常规结构化提问可用（toolPolicy.ts:383）；end_methodology 与议会件仍严格门控剔出。
    const base = bridgeFaceToolIds(tools, { sessionMode: 'execution' });
    expect(base).toContain('ask_author');
    expect(base).not.toContain('end_methodology');
    expect(base).not.toContain('dispatch_council_member');
    // methodology 活跃 → 提问回路两件在面（D12）；议会件仍剔（creationMode 未开）。
    const methodologyActive = bridgeFaceToolIds(tools, {
      sessionMode: 'execution',
      activeSkill: { kind: 'methodology' },
    });
    expect(methodologyActive).toContain('ask_author');
    expect(methodologyActive).toContain('end_methodology');
    expect(methodologyActive).not.toContain('dispatch_council_member');
    // Wave 11：仅 kind === 'methodology' 暴露 end_methodology，非 methodology 单轮叠加 skill 不挂载以防触发 ACP 重启。
    const otherSkill = bridgeFaceToolIds(tools, {
      sessionMode: 'execution',
      activeSkill: { kind: 'skill' },
    });
    expect(otherSkill).not.toContain('end_methodology');
    // creationMode 开 → 议会件在面。
    const creationOn = bridgeFaceToolIds(tools, { sessionMode: 'execution', creationMode: true });
    expect(creationOn).toContain('dispatch_council_member');
    // allowedTools 收窄：面收窄到豁免件（skill 族）+ 白名单 + （methodology 时）提问回路件。
    const narrowed = bridgeFaceToolIds(tools, {
      sessionMode: 'execution',
      activeSkill: { allowedTools: ['recall_story'], kind: 'methodology' },
    });
    expect(narrowed).toContain('recall_story');
    expect(narrowed).toContain('skill'); // ACTIVE_SKILL_SYSTEM_TOOLS 豁免
    expect(narrowed).toContain('ask_author'); // METHODOLOGY_ALWAYS_ALLOWED 豁免（D12）
    expect(narrowed).toContain('end_methodology');
    expect(narrowed).not.toContain('write_chapter'); // 白名单外
    expect(narrowed).not.toContain('spawn_agent'); // 白名单外
  });

  it('G5 W1 值等价对拍：state 封包签名 ≡ filterToolsForPolicy 直接展开 ∩ BRIDGE_TOOL_FACE（activeSkill 四态 × creationMode 两态 × 三权限档矩阵，全量 registry 面）', () => {
    registry.__clearForTest();
    registerBuiltinTools();
    const tools = registry.all();
    // activeSkill 四态：无 / 普通 skill（kind 非 methodology）/ methodology+白名单 /
    // methodology+produces（另带 permission 收紧——stricterMode 路径入矩阵；produces 是
    // gate 级键非 filter 输入，矩阵验证其不渗入面判定）。
    const activeSkillStates: Array<{
      label: string;
      value: BridgeDynamicFaceState['activeSkill'];
    }> = [
      { label: '无 activeSkill', value: undefined },
      { label: '普通 skill', value: { kind: 'skill' } },
      {
        label: 'methodology+白名单',
        value: {
          kind: 'methodology',
          allowedTools: ['query_story', 'write_chapter', 'ask_author'],
        },
      },
      {
        label: 'methodology+produces',
        value: { kind: 'methodology', produces: 'info-release-design', permission: 'readonly' },
      },
    ];
    for (const mode of ['readonly', 'suggest', 'auto'] as const) {
      for (const creationMode of [undefined, true] as const) {
        for (const { label, value: activeSkill } of activeSkillStates) {
          const state: BridgeDynamicFaceState = {
            sessionMode: mode,
            ...(activeSkill !== undefined ? { activeSkill } : {}),
            ...(creationMode !== undefined ? { creationMode } : {}),
          };
          // 被测：state 封包签名。
          const viaState = bridgeFaceToolIds(tools, state);
          // 期望：filterToolsForPolicy 直接展开（不经被测函数的解构路径）∩ 策展面。
          const directFilter = filterToolsForPolicy({
            tools,
            ...(state.sessionMode !== undefined ? { sessionMode: state.sessionMode } : {}),
            ...(activeSkill?.allowedTools !== undefined
              ? { activeSkillAllowedTools: activeSkill.allowedTools }
              : {}),
            ...(activeSkill?.permission !== undefined
              ? { activeSkillPermission: activeSkill.permission }
              : {}),
            ...(activeSkill?.kind !== undefined ? { activeSkillKind: activeSkill.kind } : {}),
            ...(creationMode !== undefined ? { creationMode } : {}),
          }).map((t) => t.id);
          const expected = BRIDGE_TOOL_FACE.filter((id) => directFilter.includes(id));
          expect(viaState, `${label} × ${mode} × creationMode=${String(creationMode)}`).toEqual(
            expected,
          );
        }
      }
    }
  });

  it('buildBridgeFaceEntries：描述改写单源 + JSON Schema 1:1（$schema 剥除）', () => {
    const entries = buildBridgeFaceEntries(fullTools(), { sessionMode: 'suggest' });
    const byName = new Map(entries.map((e) => [e.name, e]));
    // 写作域措辞改写（w0-findings §8 两例基线——剥离工作台/产品名/实现词）。
    expect(byName.get('present_result')!.description).not.toContain('工作台');
    // R12 残留措辞（F16 同族）：「正文」承重词限定为呈现性回复文字——与 agents.ts 桥
    // agent 正文呈现纪律句同句基线（CR-1 家族两站点同步）；旧措辞禁回。
    expect(byName.get('present_result')!.description).toContain(
      '呈现给用户看的呈现性回复文字（讨论/说明/评审等，不含章节正文/改稿产物）必须写在调用本工具的同一条消息里',
    );
    expect(byName.get('present_result')!.description).not.toContain('呈现给用户看的正文');
    expect(byName.get('write_chapter')!.description).toContain('完整写作流程');
    // 未列改写的统一只读门面工具沿用 registry 描述。
    expect(byName.get('recall_story')!.description).toBe('工具 recall_story 描述。');
    // inputSchema = zodToJsonSchema 产物（$schema 剥除）。
    const schema = byName.get('recall_story')!.inputSchema as Record<string, unknown>;
    expect(schema.type).toBe('object');
    expect('$schema' in schema).toBe(false);
  });
});

describe('车道判定（resolveAgyBridgeDialogueLane）', () => {
  it('面空 → off（resolver 不被调用——HTTP 模型零开销）', () => {
    const resolver = vi.fn(() => ({ mode: 'bridge' as const }));
    setAgyBridgeModeResolver(resolver);
    // F-501 起排除表空（registry 全集入面）——面交集为空只能用 policy 面剔除件构造：
    // dispatch_council_member（creationMode 缺省 = off → filterToolsForPolicy 反向过滤）。
    const lane = resolveAgyBridgeDialogueLane({
      tools: [makeTool('dispatch_council_member')],
      modelRef: { keyId: 'k', modelId: 'm' },
      state: { sessionMode: 'suggest' },
    });
    expect(lane).toEqual({ kind: 'off', reason: 'empty-face' });
    expect(resolver).not.toHaveBeenCalled();
  });

  it('可见性门透传（F-501）：methodology/creationMode 态参与 lane 判定面交集（判定/面同参——CR-12 分家不破对等）', () => {
    const resolver = vi.fn(() => ({ mode: 'bridge' as const }));
    setAgyBridgeModeResolver(resolver);
    // 仅议会件 + creationMode 开 → 面非空 → resolver 被调。
    const lane = resolveAgyBridgeDialogueLane({
      tools: [makeTool('dispatch_council_member')],
      modelRef: undefined,
      state: { sessionMode: 'suggest', creationMode: true },
    });
    expect(lane).toEqual({ kind: 'bridge' });
    // 仅提问回路件 + methodology 活跃 → 面非空。
    const methodologyLane = resolveAgyBridgeDialogueLane({
      tools: [makeTool('ask_author'), makeTool('end_methodology')],
      modelRef: undefined,
      state: { sessionMode: 'suggest', activeSkill: { kind: 'methodology' } },
    });
    expect(methodologyLane).toEqual({ kind: 'bridge' });
    // 仅 methodology 退出件且无 kind → 面空 → off（resolver 不触达）。
    const offLane = resolveAgyBridgeDialogueLane({
      tools: [makeTool('end_methodology')],
      modelRef: undefined,
      state: { sessionMode: 'suggest' },
    });
    expect(offLane).toEqual({ kind: 'off', reason: 'empty-face' });
  });

  it('resolver 未装配 → off（fail-safe 回 runLoop 纯文本）', () => {
    const lane = resolveAgyBridgeDialogueLane({
      tools: fullTools(),
      modelRef: { keyId: 'k', modelId: 'm' },
      state: { sessionMode: 'suggest' },
    });
    expect(lane).toEqual({ kind: 'off', reason: 'resolver-not-installed' });
  });

  it('resolver off（declined/not-cli）→ off 透传 reason', () => {
    setAgyBridgeModeResolver(() => ({ mode: 'off', reason: 'declined' }));
    expect(
      resolveAgyBridgeDialogueLane({
        tools: fullTools(),
        modelRef: { keyId: 'k', modelId: 'm' },
        state: { sessionMode: 'suggest' },
      }),
    ).toEqual({ kind: 'off', reason: 'declined' });
  });

  it('resolver rejected（missing-consent / conflict）→ 类型化错误（机器可读前缀）', () => {
    setAgyBridgeModeResolver(() => ({ mode: 'rejected', state: 'missing-consent', conflicts: [] }));
    const lane = resolveAgyBridgeDialogueLane({
      tools: fullTools(),
      modelRef: { keyId: 'k', modelId: 'm' },
      state: { sessionMode: 'suggest' },
    });
    expect(lane.kind).toBe('rejected');
    expect((lane as { error: AgyBridgeConsentRequiredError }).error.message).toBe(
      'agy_bridge_consent|state=missing-consent',
    );

    setAgyBridgeModeResolver(() => ({
      mode: 'rejected',
      state: 'conflict',
      conflicts: ['mcp(*)'],
    }));
    const conflictLane = resolveAgyBridgeDialogueLane({
      tools: fullTools(),
      modelRef: { keyId: 'k', modelId: 'm' },
      state: { sessionMode: 'suggest' },
    });
    expect((conflictLane as { error: AgyBridgeConsentRequiredError }).error.message).toBe(
      'agy_bridge_consent|state=conflict|rules=mcp(*)',
    );
  });

  it('resolver bridge → 判定产物零 face（CR-12：判定路径零 schema 编译——面构造归车道分支点）', () => {
    const resolver = vi.fn(() => ({ mode: 'bridge' as const }));
    setAgyBridgeModeResolver(resolver);
    const lane = resolveAgyBridgeDialogueLane({
      tools: fullTools(),
      modelRef: undefined,
      state: { sessionMode: 'suggest' },
    });
    expect(lane.kind).toBe('bridge');
    expect('face' in lane).toBe(false); // 判定产物不携带面（构造单次化在 workflow）
    expect(resolver).toHaveBeenCalledWith({ modelRef: { keyId: 'default', modelId: 'default' } });
  });

  it('conflict 规则编码（CR-7）：含分隔符的用户规则 round-trip 不损坏', () => {
    // 用户 deny/ask 规则原文可含 '|' / ';'——未编码时 UI 侧 parse 按分隔符切开。
    const nasty = ['mcp(novel-writing/write_chapter); rm -rf', 'mcp(a)|state=hacked'];
    setAgyBridgeModeResolver(() => ({ mode: 'rejected', state: 'conflict', conflicts: nasty }));
    const lane = resolveAgyBridgeDialogueLane({
      tools: fullTools(),
      modelRef: { keyId: 'k', modelId: 'm' },
      state: { sessionMode: 'suggest' },
    });
    const message = (lane as { error: AgyBridgeConsentRequiredError }).error.message;
    // 整体前缀结构不因规则内容破形：state 段恒第一、rules 恒一段。
    expect(message.startsWith('agy_bridge_consent|state=conflict|rules=')).toBe(true);
    expect(message.split('|')).toHaveLength(3);
    // 规则逐条编码后 join(';')——解码 round-trip 原文。
    const encoded = message.slice('agy_bridge_consent|state=conflict|rules='.length).split(';');
    expect(encoded.map(decodeURIComponent)).toEqual(nasty);
  });
});

describe('wire 映射（sessionMessagesToWire）', () => {
  it('assistant toolCalls / tool 逐 result / 带图 user 占位注记 / system 跳过', () => {
    const messages: SessionMessage[] = [
      { id: 'u1', role: 'user', content: '写第一章', createdAt: 1 },
      {
        id: 'a1',
        role: 'assistant',
        content: '开始检索',
        createdAt: 2,
        toolCalls: [{ id: 'tc1', name: 'query_story', arguments: '{"q":"主角"}' }],
      },
      {
        id: 't1',
        role: 'tool',
        content: '结果A\n结果B',
        createdAt: 3,
        toolResults: [
          { toolCallId: 'tc1', toolName: 'query_story', output: '结果A' },
          { toolCallId: 'tc2', toolName: 'query_relations', output: '结果B' },
        ],
      },
      {
        id: 'u2',
        role: 'user',
        content: '看这张图',
        createdAt: 4,
        images: [{ path: 'a.png', b64hash: 'h1', name: 'a.png' }],
      },
    ];
    const wire = sessionMessagesToWire(messages);
    expect(wire).toEqual([
      { role: 'user', content: '写第一章' },
      {
        role: 'assistant',
        content: '开始检索',
        toolCalls: [{ id: 'tc1', name: 'query_story', arguments: '{"q":"主角"}' }],
      },
      { role: 'tool', toolCallId: 'tc1', content: '结果A' },
      { role: 'tool', toolCallId: 'tc2', content: '结果B' },
      { role: 'user', content: '看这张图\n[图片附件：本通道暂不支持图片输入，已省略]' },
    ]);
  });

  it('悬空 toolCalls 按 resultIds 过滤（CR-6：截断历史不上悬空 call——wire 拒收整 turn 的防线）', () => {
    const messages: SessionMessage[] = [
      { id: 'u1', role: 'user', content: '查', createdAt: 1 },
      {
        // 一答一悬空（tc2 的 tool 消息在截断中丢失）；另有整条 assistant 的 toolCalls 全悬空。
        id: 'a1',
        role: 'assistant',
        content: '',
        createdAt: 2,
        toolCalls: [
          { id: 'tc1', name: 'query_story', arguments: '{}' },
          { id: 'tc2', name: 'query_relations', arguments: '{}' },
        ],
      },
      {
        id: 't1',
        role: 'tool',
        content: '结果A',
        createdAt: 3,
        toolResults: [{ toolCallId: 'tc1', toolName: 'query_story', output: '结果A' }],
      },
      {
        // 全悬空（崩溃落在持久化之间——后续轮次不得整 turn 被拒收）。
        id: 'a2',
        role: 'assistant',
        content: '继续',
        createdAt: 4,
        toolCalls: [{ id: 'tc9', name: 'write_chapter', arguments: '{}' }],
      },
      { id: 'u2', role: 'user', content: '下一步', createdAt: 5 },
    ];
    const wire = sessionMessagesToWire(messages);
    expect(wire).toEqual([
      { role: 'user', content: '查' },
      // a1：只保留有 result 的 tc1（tc2 悬空——过滤）。
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'tc1', name: 'query_story', arguments: '{}' }],
      },
      { role: 'tool', toolCallId: 'tc1', content: '结果A' },
      // a2：toolCalls 全悬空 → 不带 toolCalls 键（不带空数组上 wire）。
      { role: 'assistant', content: '继续' },
      { role: 'user', content: '下一步' },
    ]);
  });
});

describe('executor：持久化同构映射（与 runLoop 产物 shape 对拍）', () => {
  it('工具对 live 落盘（assistant.toolCalls + tool.toolResults 成对）+ 终文 assistant（同 delta messageId 锚）', async () => {
    const requests: BridgeTurnRequest[] = [];
    const deltas: Array<{ channel: string; delta: string; toolName?: string }> = [];
    const notices: string[] = [];
    const persisted: SessionMessage[] = [];
    setBridgeTurnFn(async (req) => {
      requests.push(req);
      req.onDelta?.({ type: 'text', delta: '检索中' });
      req.onPhase?.({ kind: 'tool-started', toolName: 'query_story', stepIndex: 1 });
      req.onToolCall?.({
        toolId: 'query_story',
        arguments: { q: '主角' },
        ok: true,
        output: '结果A',
        metadata: { someMeta: 1 },
      });
      req.onPhase?.({ kind: 'sendback' });
      req.onPhase?.({ kind: 'soft-denied' });
      req.onDelta?.({ type: 'text', delta: '。终文' });
      return makeOutcome({ text: '终文。' });
    });
    const result = await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'C:/proj',
      messages: [{ id: 'u1', role: 'user', content: '写第一章', createdAt: 1 }],
      systemPrompt: 'SYSTEM',
      tools: fullTools(),
      modelRef: { keyId: 'k', modelId: 'm' },
      sessionKey: 'dialogue:s1',
      permissionMode: 'suggest',
      behaviorMode: 'plan',
      abort: new AbortController().signal,
      onMessage: (msg) => persisted.push(msg),
      emitDelta: (event) =>
        deltas.push({ channel: event.channel, delta: event.delta, toolName: event.toolName }),
      onNotice: (n) => notices.push(n.notice),
    });

    // seam 请求形态：system 原样（无工具描述拼接）、wire 消息、requirePresentResult 按
    // behaviorMode=plan、面 = suggest 档策集。
    expect(requests).toHaveLength(1);
    expect(requests[0]!.system).toBe('SYSTEM');
    expect(requests[0]!.messages).toEqual([{ role: 'user', content: '写第一章' }]);
    expect(requests[0]!.requirePresentResult).toBe(true);
    expect(requests[0]!.face.map((f) => f.name)).toEqual([
      // 注：entries 沿 tools 注册序（buildBridgeFaceEntries 遍历 tools 数组），非策展表序；
      // suggest 非 execution 档，outline_update（diff）与 memory_update（write）均被 policy 剔除；spawn_agent（本地只读件）在场。
      'present_result',
      'write_chapter',
      'recall_story',
      'spawn_agent',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
    ]);
    expect(requests[0]!.sessionKey).toBe('dialogue:s1');

    // delta 流：text 两段 + tool 相位一次（「正在调用 X」）。
    expect(
      deltas
        .filter((d) => d.channel === 'text')
        .map((d) => d.delta)
        .join(''),
    ).toBe('检索中。终文');
    const toolPhase = deltas.find((d) => d.channel === 'tool');
    expect(toolPhase?.toolName).toBe('query_story');

    // 通知：sendback + soft-denied（相位 → bridge-notice 面）。
    expect(notices).toEqual(['sendback', 'soft-denied']);

    // 持久化 shape 对拍（与 runLoop 产物同构）：
    //   [assistant(toolCalls), tool(toolResults+metadata), assistant 终文]
    expect(persisted.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant']);
    const callAssistant = persisted[0]!;
    expect(callAssistant.content).toBe('');
    expect(callAssistant.toolCalls).toHaveLength(1);
    const callName = callAssistant.toolCalls![0]!.name;
    const callId = callAssistant.toolCalls![0]!.id;
    expect(callName).toBe('query_story');
    expect(JSON.parse(callAssistant.toolCalls![0]!.arguments)).toEqual({ q: '主角' });
    const toolMsg = persisted[1]!;
    expect(toolMsg.toolResults).toHaveLength(1);
    expect(toolMsg.toolResults![0]!).toMatchObject({
      toolCallId: callId,
      toolName: 'query_story',
      output: '结果A',
    });
    expect(toolMsg.toolResults![0]!.metadata).toEqual({ someMeta: 1 });
    expect(toolMsg.content).toBe('结果A');
    // 终文与 delta 流同 messageId 锚（UI 占位→终帧替换）。
    expect(persisted[2]!.content).toBe('终文。');
    expect(result.map((m) => m.role)).toEqual(['assistant', 'tool', 'assistant']);
    expect(result[2]!.id).toBe(persisted[2]!.id);
  });

  it('R5 相位转发：内置工具步 → bridge-notice（builtin-tool-started + toolName）；桥工具相位仍只走 tool 通道', async () => {
    const deltas: Array<{ channel: string; toolName?: string }> = [];
    const notices: Array<{ notice: string; toolName?: string }> = [];
    setBridgeTurnFn(async (req) => {
      req.onPhase?.({ kind: 'tool-started', toolName: 'query_story', stepIndex: 1 });
      req.onPhase?.({ kind: 'builtin-tool-started', toolName: 'list_dir', stepIndex: 2 });
      return makeOutcome({ text: '收尾。' });
    });
    await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'p',
      messages: [],
      systemPrompt: '',
      tools: fullTools(),
      modelRef: undefined,
      sessionKey: 'k',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: () => {},
      emitDelta: (event) => deltas.push({ channel: event.channel, toolName: event.toolName }),
      onNotice: (n) => notices.push({ notice: n.notice, toolName: n.toolName }),
    });
    // 桥工具相位 → tool 通道（「正在调用 X」占位 chip），不入通知面。
    expect(deltas).toEqual([{ channel: 'tool', toolName: 'query_story' }]);
    // 内置工具步 → 通知面（与桥工具相位视觉可区分），携被调工具名。
    expect(notices).toEqual([{ notice: 'builtin-tool-started', toolName: 'list_dir' }]);
  });

  it('R6 相位转发：内置工具被权限拦下 → bridge-notice（builtin-tool-denied）；无名形态不带 toolName 键', async () => {
    const deltas: Array<{ channel: string; toolName?: string }> = [];
    const notices: Array<{ notice: string; toolName?: string }> = [];
    setBridgeTurnFn(async (req) => {
      // 有名（流事件 error 主信号）/ 无名（stderr 兜底信号无步上下文）两种形态。
      req.onPhase?.({ kind: 'builtin-tool-denied', toolName: 'list_dir', stepIndex: 3 });
      req.onPhase?.({ kind: 'builtin-tool-denied' });
      return makeOutcome({ text: '收尾。' });
    });
    await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'p',
      messages: [],
      systemPrompt: '',
      tools: fullTools(),
      modelRef: undefined,
      sessionKey: 'k',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: () => {},
      emitDelta: (event) => deltas.push({ channel: event.channel, toolName: event.toolName }),
      onNotice: (n) => notices.push({ ...n }),
    });
    // 内置工具被拒不走 tool 通道（与桥工具相位分开——防 UI 显示「正在调用 X」的错误语义）。
    expect(deltas).toEqual([]);
    expect(notices).toEqual([
      { notice: 'builtin-tool-denied', toolName: 'list_dir' },
      { notice: 'builtin-tool-denied' },
    ]);
    // 缺席即不带键（条件展开——undefined 不混进通知载荷）。
    expect('toolName' in notices[0]!).toBe(true);
    expect('toolName' in notices[1]!).toBe(false);
  });

  it('W4 相位转发：stall-nudged → bridge-notice fallthrough 映射（无 toolName、零新分支）', async () => {
    const notices: Array<{ notice: string; toolName?: string }> = [];
    setBridgeTurnFn(async (req) => {
      req.onPhase?.({ kind: 'stall-nudged' });
      return makeOutcome({ text: '收尾。' });
    });
    await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'p',
      messages: [],
      systemPrompt: '',
      tools: fullTools(),
      modelRef: undefined,
      sessionKey: 'k',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: () => {},
      onNotice: (n) => notices.push({ ...n }),
    });
    // fallthrough：{notice:'stall-nudged'}——UI 通知条/W5 宿主日志的唯一可见路径
    //（CR-5 补口：此前该映射零测试）。
    expect(notices).toEqual([{ notice: 'stall-nudged' }]);
    expect('toolName' in notices[0]!).toBe(false); // 缺席即不带键
  });

  it('失败工具结果 = "Error: " 前缀（gate 拒绝/执行异常同形——mirror runLoop 惯例）；metadata 不携带', async () => {
    const persisted: SessionMessage[] = [];
    setBridgeTurnFn(async (req) => {
      req.onToolCall?.({
        toolId: 'outline_update',
        ok: false,
        error: '工具 outline_update 不在本次会话可用的工具面内',
        gate: 'face',
      });
      return makeOutcome({ text: 'done' });
    });
    await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'p',
      messages: [],
      systemPrompt: '',
      tools: fullTools(),
      modelRef: undefined,
      sessionKey: 'k',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: (m) => persisted.push(m),
    });
    const toolMsg = persisted.find((m) => m.role === 'tool')!;
    expect(toolMsg.content).toBe('Error: 工具 outline_update 不在本次会话可用的工具面内');
    expect(toolMsg.toolResults![0]!.metadata).toBeUndefined();
  });

  it('Tier 2 envelope 透传：metadata.field_patch 随 tool result 落盘（UI 捕获层素材——AC8 agent 面）', async () => {
    const persisted: SessionMessage[] = [];
    setBridgeTurnFn(async (req) => {
      req.onToolCall?.({
        toolId: 'outline_update',
        arguments: { autoApply: false },
        ok: true,
        output: '已提议修改，等待作者审阅。',
        metadata: {
          type: 'field_patch',
          field: 'outline',
          patches: [{ op: 'add', path: '/phases/0', value: {} }],
        },
      });
      return makeOutcome({ text: '已提议。' });
    });
    await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'p',
      messages: [],
      systemPrompt: '',
      tools: fullTools(),
      modelRef: undefined,
      sessionKey: 'k',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: (m) => persisted.push(m),
    });
    const toolMsg = persisted.find((m) => m.role === 'tool')!;
    expect(toolMsg.toolResults![0]!.metadata).toMatchObject({
      type: 'field_patch',
      field: 'outline',
    });
  });

  it('abort 中断落盘门：delta 已流 → aborted_partial（预分配锚）；零流 → 不落（!text && !reasoning 丢弃）', async () => {
    const makeAbortError = (): Error => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return err;
    };
    // 已流文本。
    const persistedA: SessionMessage[] = [];
    setBridgeTurnFn(async (req) => {
      req.onDelta?.({ type: 'text', delta: '部分正文' });
      throw makeAbortError();
    });
    await expect(
      runBridgeExecutor({
        sessionId: 's1',
        projectPath: 'p',
        messages: [],
        systemPrompt: '',
        tools: fullTools(),
        modelRef: undefined,
        sessionKey: 'k',
        permissionMode: 'suggest',
        behaviorMode: 'normal',
        abort: new AbortController().signal,
        onMessage: (m) => persistedA.push(m),
        emitDelta: () => {},
      }),
    ).rejects.toThrow(/aborted/);
    expect(persistedA).toHaveLength(1);
    expect(persistedA[0]!.kind).toBe('aborted_partial');
    expect(persistedA[0]!.content).toBe('部分正文');

    // 零流文本。
    const persistedB: SessionMessage[] = [];
    setBridgeTurnFn(async () => {
      throw makeAbortError();
    });
    await expect(
      runBridgeExecutor({
        sessionId: 's1',
        projectPath: 'p',
        messages: [],
        systemPrompt: '',
        tools: fullTools(),
        modelRef: undefined,
        sessionKey: 'k',
        permissionMode: 'suggest',
        behaviorMode: 'normal',
        abort: new AbortController().signal,
        onMessage: (m) => persistedB.push(m),
      }),
    ).rejects.toThrow(/aborted/);
    expect(persistedB).toHaveLength(0);
  });

  it('非 abort 错误原样上抛且不落 partial（error 语义不变）', async () => {
    const persisted: SessionMessage[] = [];
    setBridgeTurnFn(async (req) => {
      req.onDelta?.({ type: 'text', delta: '已流' });
      throw new Error('quota exceeded');
    });
    await expect(
      runBridgeExecutor({
        sessionId: 's1',
        projectPath: 'p',
        messages: [],
        systemPrompt: '',
        tools: fullTools(),
        modelRef: undefined,
        sessionKey: 'k',
        permissionMode: 'suggest',
        behaviorMode: 'normal',
        abort: new AbortController().signal,
        onMessage: (m) => persisted.push(m),
        emitDelta: () => {},
      }),
    ).rejects.toThrow(/quota/);
    expect(persisted).toHaveLength(0);
  });

  it('abort 竞态（CR-3）：exit-observer 形态错误 + signal 已断 → 按 abort 语义落 aborted_partial', async () => {
    // kill 级联下 502 可能先于 abort listener settle——错误形态非 AbortError 但 signal 已断。
    const controller = new AbortController();
    const persisted: SessionMessage[] = [];
    setBridgeTurnFn(async (req) => {
      req.onDelta?.({ type: 'text', delta: '竞态中已流文本' });
      controller.abort(); // 错误上抛前 signal 已断（exit-observer 抢跑形态）
      const err = new Error('antigravity-cli process exited (code 1) before the turn result');
      err.name = 'ProtocolHttpError';
      throw err;
    });
    await expect(
      runBridgeExecutor({
        sessionId: 's1',
        projectPath: 'p',
        messages: [],
        systemPrompt: '',
        tools: fullTools(),
        modelRef: undefined,
        sessionKey: 'k',
        permissionMode: 'suggest',
        behaviorMode: 'normal',
        abort: controller.signal,
        onMessage: (m) => persisted.push(m),
        emitDelta: () => {},
      }),
    ).rejects.toThrow(/exited/); // 原错误原样上抛（形态不被改写）
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.kind).toBe('aborted_partial');
    expect(persisted[0]!.content).toBe('竞态中已流文本');
  });

  it('终文持久化 throw 不翻 error 态（CR-4：成功 turn 照常返回 + 错误留日志）', async () => {
    setBridgeTurnFn(async () => makeOutcome({ text: '终文。' }));
    const result = await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'p',
      messages: [],
      systemPrompt: '',
      tools: fullTools(),
      modelRef: undefined,
      sessionKey: 'k',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: (m) => {
        if (m.role === 'assistant' && m.content === '终文。')
          throw new Error('jsonl append failed');
      },
    });
    // turn 不 reject：result 仍含终文（onMessage 失败不吞结果）。
    expect(result.map((m) => m.role)).toEqual(['assistant']);
    expect(result[0]!.content).toBe('终文。');
  });

  it('onNotice 消费者 throw 不中断桥 turn（CR-5：记 warn 后继续）', async () => {
    setBridgeTurnFn(async (req) => {
      req.onPhase?.({ kind: 'sendback' });
      req.onPhase?.({ kind: 'soft-denied' });
      return makeOutcome({ text: '照常完成。' });
    });
    const persisted: SessionMessage[] = [];
    const result = await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'p',
      messages: [],
      systemPrompt: '',
      tools: fullTools(),
      modelRef: undefined,
      sessionKey: 'k',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: (m) => persisted.push(m),
      onNotice: () => {
        throw new Error('UI dispatcher exploded');
      },
    });
    expect(result[result.length - 1]!.content).toBe('照常完成。');
    expect(persisted).toHaveLength(1);
  });

  it('空终文且有工具对 → 跳过终文 broadcast（CR-15：不产空气泡）', async () => {
    const persisted: SessionMessage[] = [];
    setBridgeTurnFn(async (req) => {
      req.onToolCall?.({ toolId: 'query_story', arguments: {}, ok: true, output: '结果' });
      return makeOutcome({ text: '' }); // agy 侧只产工具调用不落正文
    });
    const result = await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'p',
      messages: [],
      systemPrompt: '',
      tools: fullTools(),
      modelRef: undefined,
      sessionKey: 'k',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: (m) => persisted.push(m),
    });
    expect(result.map((m) => m.role)).toEqual(['assistant', 'tool']); // 无终文 assistant
    expect(persisted.map((m) => m.role)).toEqual(['assistant', 'tool']);
  });

  it('空终文且零工具对 → 终文照常 broadcast（CR-15 只收空+有工具对的交集面）', async () => {
    const persisted: SessionMessage[] = [];
    setBridgeTurnFn(async () => makeOutcome({ text: '' }));
    await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'p',
      messages: [],
      systemPrompt: '',
      tools: fullTools(),
      modelRef: undefined,
      sessionKey: 'k',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: (m) => persisted.push(m),
    });
    expect(persisted.map((m) => m.role)).toEqual(['assistant']); // 现行为保持（非 CR 面）
  });

  it('face 注入优先（CR-12：车道判定处单次构造直传——executor 零重编译）', async () => {
    const injected: BridgeFaceEntry[] = [
      {
        name: 'present_result',
        description: '注入面标记。',
        inputSchema: { type: 'object', marker: 'injected' },
      },
    ];
    const requests: BridgeTurnRequest[] = [];
    setBridgeTurnFn(async (req) => {
      requests.push(req);
      return makeOutcome({ text: 'ok' });
    });
    await runBridgeExecutor({
      sessionId: 's1',
      projectPath: 'p',
      messages: [],
      systemPrompt: '',
      tools: fullTools(),
      modelRef: undefined,
      sessionKey: 'k',
      permissionMode: 'suggest',
      behaviorMode: 'normal',
      abort: new AbortController().signal,
      onMessage: () => {},
      face: injected,
    });
    expect(requests[0]!.face).toBe(injected); // 引用直传（非重算副本）
  });

  it('seam 未装配 → 响亮失败（wiring 漏装配不静默）', async () => {
    await expect(
      runBridgeExecutor({
        sessionId: 's1',
        projectPath: 'p',
        messages: [],
        systemPrompt: '',
        tools: fullTools(),
        modelRef: undefined,
        sessionKey: 'k',
        permissionMode: 'suggest',
        behaviorMode: 'normal',
        abort: new AbortController().signal,
        onMessage: () => {},
      }),
    ).rejects.toThrow(/setBridgeTurnFn first/);
  });
});

describe('native stream integration (legacy bridge seams cannot select a second executor)', () => {
  let projectPath = '';
  let createdSessionId: string | undefined;
  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-bridge-lane-'));
    createdSessionId = undefined;
    registry.__clearForTest();
    registry.register(
      makeTool('recall_story', {
        execute: async () => ({ title: 'recall_story', output: '结果' }),
      }),
    );
    registry.register(makeTool('read_chapters'));
  });
  afterEach(async () => {
    if (createdSessionId) (await import('../src/agent/session')).deleteSession(createdSessionId);
    (await import('../src/agent/persistence')).closeDb(projectPath);
    rmBestEffort(projectPath);
    registry.__clearForTest();
    __clearBridgeSeamsForTest();
  });
  async function makeRuntime(generate: ReturnType<typeof vi.fn<GenerateFn>>, refusal = false) {
    const { scriptedNativePorts } = await import('./scriptedNativeFixtures');
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const native = scriptedNativePorts(generate);
    const frames: import('@closure/shared-contracts').PiNativeTurnInput[] = [];
    const drive = native.runNativeTurn;
    native.runNativeTurn = async (input, execute) => {
      frames.push(input);
      return drive(input, execute);
    };
    if (refusal)
      native.resolveExternalTurnMode = async () => {
        throw new AgyBridgeConsentRequiredError('missing-consent', []);
      };
    return { runtime: createWorkflowRuntime({ generate, nativeDialogue: native }), frames };
  }
  async function preload(sessionId: string, withFile: boolean, answered = false) {
    const { addMessage } = await import('../src/agent/session');
    addMessage(sessionId, {
      id: 'a-preload',
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'tc-preload', name: 'skill', arguments: '{"name":"information-gap-method"}' },
      ],
      createdAt: 1,
    });
    addMessage(sessionId, {
      id: 't-preload',
      role: 'tool',
      content: 'SKILL.md 载荷',
      toolResults: [
        {
          toolCallId: 'tc-preload',
          toolName: 'skill',
          output: 'SKILL.md 载荷',
          metadata: {
            activeSkill: {
              name: 'information-gap-method',
              allowedTools: ['info_release_map_update', 'promise_ledger_update'],
              permission: 'suggest',
              kind: 'methodology',
              produces: 'info-release-design',
            },
          },
        },
      ],
      createdAt: 2,
    });
    if (answered) {
      addMessage(sessionId, {
        id: 'a-ask',
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'tc-ask', name: 'ask_author', arguments: '{"question":"信息差从哪开始？"}' },
        ],
        createdAt: 3,
      });
      addMessage(sessionId, {
        id: 't-ask',
        role: 'tool',
        content: '作者选择了候选 0',
        toolResults: [
          {
            toolCallId: 'tc-ask',
            toolName: 'ask_author',
            output: '作者选择了候选 0：「开局即揭」',
            metadata: { authorAnswer: { kind: 'candidate', index: 0, text: '开局即揭' } },
          },
        ],
        createdAt: 4,
      });
    }
    if (withFile) {
      const dir = path.join(projectPath, '.orison', 'skills', 'information-gap-method');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'SKILL.md'),
        [
          '---',
          'name: information-gap-method',
          'description: 信息差设计方法论',
          'kind: methodology',
          'appliesTo: 场景设计',
          'produces: info-release-design',
          'allowed-tools: [info_release_map_update, promise_ledger_update]',
          'permission: suggest',
          '---',
          '# 信息差设计',
          '测试用方法论骨架。',
        ].join('\n'),
        'utf-8',
      );
    }
    for (const id of [
      'info_release_map_update',
      'promise_ledger_update',
      'ask_author',
      'end_methodology',
      'skill',
    ])
      registry.register(makeTool(id));
  }
  it('native owns tool callbacks, committed tool pairs and final answer even when the legacy resolver says bridge', async () => {
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'native-query', name: 'recall_story', arguments: '{}' }],
        finishReason: 'tool-use',
      })
      .mockResolvedValueOnce({ content: '桥终文。', finishReason: 'stop' });
    const { runtime, frames } = await makeRuntime(generate);
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    createdSessionId = session.id;
    const oldBridge = vi.fn(async () => makeOutcome({ text: 'retired result' }));
    setAgyBridgeModeResolver(() => ({ mode: 'bridge' }));
    setBridgeTurnFn(oldBridge);
    const events: string[] = [];
    await runtime.streamMessage({
      sessionId: session.id,
      content: '查一下主角设定',
      abortSignal: new AbortController().signal,
      sendEvent: (event) => events.push(event.type),
    });
    expect(oldBridge).not.toHaveBeenCalled();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(frames).toHaveLength(1);
    expect(frames[0]!.sessionId).toBe(session.id);
    expect(session.messages.map((message) => message.kind ?? message.role)).toEqual([
      'user',
      'session_state_note',
      'assistant',
      'tool',
      'assistant',
    ]);
    expect(
      session.messages.find((message) => message.role === 'tool')?.toolResults?.[0],
    ).toMatchObject({ toolName: 'recall_story', output: '结果' });
    expect(session.messages.at(-1)?.content).toBe('桥终文。');
    expect(events).toEqual(expect.arrayContaining(['done', 'assistant', 'tool']));
  });
  it('resolver off retains native text and state-note history, with zero legacy bridge calls', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '纯文本回答。',
      finishReason: 'stop',
    }));
    const { runtime } = await makeRuntime(generate);
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    createdSessionId = session.id;
    const bridge = vi.fn(async () => makeOutcome());
    setAgyBridgeModeResolver(() => ({ mode: 'off', reason: 'not-cli' }));
    setBridgeTurnFn(bridge);
    await runtime.streamMessage({
      sessionId: session.id,
      content: 'hi',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(bridge).not.toHaveBeenCalled();
    expect(session.messages.map((message) => message.kind ?? message.role)).toEqual([
      'user',
      'session_state_note',
      'assistant',
    ]);
  });
  it('native methodology nudge is a separate bounded intake and is retained as a business nudge fact', async () => {
    const generate = vi.fn<GenerateFn>(async () => ({
      content: '第一问【认知盘点】……泛化候选',
      finishReason: 'stop',
    }));
    const { runtime, frames } = await makeRuntime(generate);
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    createdSessionId = session.id;
    await preload(session.id, false);
    await runtime.streamMessage({
      sessionId: session.id,
      content: '继续方法论提问',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(frames).toHaveLength(2);
    expect(frames[1]!.requestId).toBe(`${frames[0]!.requestId}:nudge`);
    expect(frames[1]!.followUpOfRequestId).toBe(frames[0]!.requestId);
    const nudges = session.messages.filter((message) => message.kind === 'methodology_nudge');
    expect(nudges).toHaveLength(1);
    expect(nudges[0]!.content).toContain('ask_author');
    expect(frames[1]!.userContent).toBe(nudges[0]!.content);
    expect(generate.mock.calls[1]![0].at(-1)?.content).toBe(nudges[0]!.content);
    expect(session.messages.map((message) => message.kind ?? message.role)).toEqual([
      'assistant',
      'tool',
      'user',
      'session_state_note',
      'assistant',
      'methodology_nudge',
      'assistant',
    ]);
  });
  it('native consent refusal retains the protocol error, error event and zero provider/tool execution', async () => {
    const generate = vi.fn<GenerateFn>();
    const { runtime, frames } = await makeRuntime(generate, true);
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    createdSessionId = session.id;
    const errors: string[] = [];
    await expect(
      runtime.streamMessage({
        sessionId: session.id,
        content: 'hi',
        abortSignal: new AbortController().signal,
        sendEvent: (event) => {
          if (event.type === 'error') errors.push(event.data.message);
        },
      }),
    ).rejects.toBeInstanceOf(AgyBridgeConsentRequiredError);
    expect(generate).not.toHaveBeenCalled();
    expect(frames).toHaveLength(0);
    expect(errors).toEqual(['agy_bridge_consent|state=missing-consent']);
    expect(session.status).toBe('error');
  });
  it('ending the loaded methodology explicitly releases its historical restriction on the next observed native round', async () => {
    const generate = vi
      .fn<GenerateFn>()
      .mockResolvedValueOnce({
        content: '',
        toolCalls: [{ id: 'method-end', name: 'end_methodology', arguments: '{}' }],
        finishReason: 'tool-use',
      })
      .mockResolvedValueOnce({ content: '普通对话已恢复。', finishReason: 'stop' });
    const { runtime } = await makeRuntime(generate);
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    createdSessionId = session.id;
    await preload(session.id, false, true);
    const { endMethodologyTool } = await import('../src/tool/end-methodology');
    registry.register(endMethodologyTool);
    registry.register(makeTool('spawn_agent'));
    await runtime.streamMessage({
      sessionId: session.id,
      content: '结束方法论',
      abortSignal: new AbortController().signal,
      sendEvent: () => {},
    });
    // P0-2: unified readonly facades stay available during active skill, while non-whitelisted tools stay blocked until end_methodology.
    expect(generate.mock.calls[0]![2].map((tool) => tool.id)).toContain('recall_story');
    expect(generate.mock.calls[0]![2].map((tool) => tool.id)).not.toContain('spawn_agent');
    expect(generate.mock.calls[1]![2].map((tool) => tool.id)).toContain('spawn_agent');
    expect(generate.mock.calls[1]![2].map((tool) => tool.id)).toContain('recall_story');
    expect(generate.mock.calls[1]![2].map((tool) => tool.id)).toContain('read_chapters');
    expect(
      session.messages.some((message) =>
        message.toolResults?.some((result) => result.metadata?.activeSkillEnd === true),
      ),
    ).toBe(true);
  });
  it.each([true, false])(
    'historical active skill keeps its exact permission/produces, current readonly face and question loop (file exists=%s)',
    async (withFile) => {
      const generate = vi.fn<GenerateFn>(async () => ({
        content: '桥终文。',
        finishReason: 'stop',
      }));
      const { runtime, frames } = await makeRuntime(generate);
      const session = runtime.createSession({
        agentName: 'writer',
        projectPath,
        mode: 'discussion',
      });
      createdSessionId = session.id;
      await preload(session.id, withFile, withFile);
      const bridge = vi.fn(async () => makeOutcome());
      setAgyBridgeModeResolver(() => ({ mode: 'bridge' }));
      setBridgeTurnFn(bridge);
      await runtime.streamMessage({
        sessionId: session.id,
        content: '继续方法论提问',
        abortSignal: new AbortController().signal,
        sendEvent: () => {},
      });
      expect(bridge).not.toHaveBeenCalled();
      expect(frames).toHaveLength(withFile ? 1 : 2);
      // Persisted suggest/allowedTools metadata cannot grant execution to the current discussion scope.
      expect(session.permissionMode).toBe('discussion');
      const expected = ['ask_author', 'end_methodology', 'read_chapters', 'recall_story', 'skill'];
      for (const frame of frames) {
        const visible = await frame.resolveTools!();
        expect(visible.map((tool) => tool.id).sort()).toEqual([...expected].sort());
        expect(visible.map((tool) => tool.id)).not.toContain('info_release_map_update');
        expect(visible.map((tool) => tool.id)).not.toContain('promise_ledger_update');
        expect(frame.systemPrompt).toContain('ask_author');
        expect(visible.map((tool) => tool.id)).not.toContain('query_story');
        expect(visible.map((tool) => tool.id)).not.toContain('read_file');
      }
      const active = session.messages[1]!.toolResults![0]!.metadata!.activeSkill;
      expect(active).toEqual({
        name: 'information-gap-method',
        kind: 'methodology',
        permission: 'suggest',
        allowedTools: ['info_release_map_update', 'promise_ledger_update'],
        produces: 'info-release-design',
      });
      const { countAnsweredAskAuthors } = await import('../src/runtime/methodologyDiscipline');
      expect(countAnsweredAskAuthors(session.messages)).toBe(withFile ? 1 : 0);
      if (!withFile) {
        const nudge = session.messages.find((message) => message.kind === 'methodology_nudge');
        expect(nudge).toBeDefined();
        expect(frames[1]!.userContent).toBe(nudge!.content);
      }
    },
  );
});
