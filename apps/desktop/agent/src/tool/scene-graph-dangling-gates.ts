import type { z } from 'zod';
import { findDanglingSceneRefs, type DanglingSceneRef } from '@closure/shared-contracts';
import { defineTool } from './define';
import { executeRemoteTool } from './remote';
import {
  danglingFieldLabel,
  noteSnippet,
  readDanglingSceneRefInputsBestEffort,
} from './dangling-scene-refs';
import type { ToolDefinition, ToolResult } from '../types';

// ── task 09-23-e9-followup-fixes W2 战线 C：scene_graph_update 悬空引用对账 Warn 包装 ──
//
// 背景：方法论期（信息差/欲望情绪 skill）允许 info_release entries / promise beats 的 sceneRef
// 填语义占位 id 悬空待场景落地（9.2b-d skill 明文指引）；场景由建场者（story-planner 子 agent
// 或 leader 直改）落地——落地时悬空应收敛，但收敛动作此前零机械兜底（对账信号只活在汇报文字）。
//
// 接线位置（为什么在 agent 侧包装层而非 shell handler）：mirror outline-quality-gates 先例——
// scene_graph_update 的执行 handler 在 shell（sceneGraphHandlers.ts），本包装在 agent 注册层把
// remoteToolProxy 换成**同 id 委托包装**：execute 先转发注入的 ExecuteToolFn（转发语义零变——
// shell 照常产 field_patch envelope / autoApply 直落），再对**投影后的完整 graph**（envelope/
// applied 结果自带的 data，等价 outline 包装 CR-7 的「合并后结果」）× info_release_map ×
// promise_registry 交叉跑 findDanglingSceneRefs（shared-contracts 纯函数）。剩余悬空 →
// **不阻断**（Warn 级）：output 追加说人话提示段（当轮 LLM——leader 或规划员——可见，可立即
// 承接重发；tool result 卡在 chat 可见）+ metadata.qualityGateIssues 附加键（envelope 本体零变，
// additive 键向后兼容；UI 消费面缺失是 dogfood-round2-49 既有 defer，不堵本批）。
//
// 🔑 Warn 挂建场侧不挂写入侧：fresh 项目「先方法论后建场」是合法时序（skill 明文指引），在
// info_release_map_update / promise_ledger_update 写入侧报悬空会常态误报（research C §3.2 教训，
// mirror relatedEpisodeId defer 先例）；建场落地才是对账收敛点——本包装天然双覆盖规划员派发与
// leader 直改两路建场入口（都经 scene_graph_update）。
//
// severity 恒 'warning'：悬空 ≠ 结构非法（sceneGraphSchema 不管 cross-field 引用）——「故意占位
// 还是拼错」的语义分野归 LLM/人审（ADR-3 范式判据），机械面只做存在性提示不拒不判意图。

/** 悬空引用议题（载体形态 mirror OutlineQualityGateIssue / SceneGraphIssue：
 * code/severity/message/targets/suggestion + 机械定位 refId/ownerHint additive）。 */
export interface SceneDanglingGateIssue {
  code: 'dangling_scene_ref';
  severity: 'warning';
  /** 叙事语言表述（读者是作者与 LLM，非字段术语）。 */
  message: string;
  /** 悬空所在的意图轨 field（供 UI/后续定位）。 */
  targets: { kind: 'field'; id: DanglingSceneRef['field'] }[];
  /** 叙事语言修复建议（对账动作与工具机制——beat sceneRef 是身份字段不可直接改）。 */
  suggestion: string;
  /** 占位场景 id（机械定位）。 */
  refId: string;
  /** 待改写条目锚：info_release = entry.id；promise beat = beat.id。 */
  ownerHint: string;
}

/**
 * 把悬空议题挂进 tool result（Warn 级，不阻断——envelope/落盘照常）：
 * - output 追加「悬空引用提示」段（说人话——当轮 LLM 可见，可立即承接对账）；
 * - metadata 附加 qualityGateIssues（additive 键，envelope 本体不动）。
 */
export function attachSceneDanglingGates(
  result: ToolResult,
  dangling: DanglingSceneRef[],
): ToolResult {
  if (dangling.length === 0) return result;
  const issues: SceneDanglingGateIssue[] = dangling.map((d) => ({
    code: 'dangling_scene_ref',
    severity: 'warning',
    message: `${danglingFieldLabel(d.field)}里条目「${d.ownerHint}」还挂着占位场景 id「${d.refId}」——当前场景结构里没有这个 id 的场${noteSnippet(d.note)}`,
    targets: [{ kind: 'field', id: d.field }],
    suggestion:
      '建场后按语义把占位 id 换成真场景 id：信息释放计划条目用 update_entry 整条改写 sceneRef；读者债 beat 用 remove_beat + add_beat 重挂（sceneRef 不可直接改）',
    refId: d.refId,
    ownerHint: d.ownerHint,
  }));
  const lines = dangling.map(
    (d) =>
      `- [${danglingFieldLabel(d.field)}] 条目「${d.ownerHint}」占位 id「${d.refId}」${noteSnippet(d.note)}`,
  );
  const reviewNote =
    ((result.metadata ?? {}) as Record<string, unknown>).type === 'field_patch'
      ? '本次改动会呈给作者审阅'
      : '本次改动已直接落盘';
  return {
    ...result,
    output: `${result.output}\n\n悬空引用提示（不阻断——${reviewNote}；本次落场后仍有 ${dangling.length} 条引用未对上，指向的场景 id 还不存在）：\n${lines.join('\n')}\n建议承接对账：按语义把这些占位 id 换成真场景 id（信息释放计划用 update_entry 整条改写 sceneRef；读者债 beat 用 remove_beat + add_beat 重挂）。`,
    metadata: { ...(result.metadata ?? {}), qualityGateIssues: issues },
  };
}

/**
 * scene_graph_update 注册件（W2 战线 C）：mirror remoteToolProxy 的转发（同一 executeRemoteTool
 * 单源——shell handler 行为零变），成功提案后对投影结果交叉验悬空引用（见模块头注）。
 * id/description/parameters 与 shell toolExecution 契约同步（本批零改动——只换注册载体）。
 *
 * 成功两形都自带投影后完整 graph（metadata.data）：field_patch envelope（缺省人审路径）与
 * {ok, applied:true}（autoApply 直落路径）——检测都覆盖（autoApply 落盘后悬空同样该被看见）。
 * 非 success 形（handler 拒绝 / error）直返原样不贴 gates（mirror outline 包装 CR-8：失败也
 * 告警会训练消费者无视质量门），且不发读通道请求（失败路径零额外开销）。
 *
 * 读通道 best-effort（readDanglingSceneRefInputsBestEffort）：读失败 → null → 检测跳过该
 * field（scene_graph 侧不可读的情况不存在——检测吃的是成功结果自带的 data，非盘上现值）。
 */
export function sceneGraphUpdateWithDanglingGates<TParams>(def: {
  id: string;
  description: string;
  parameters: z.ZodType<TParams>;
}): ToolDefinition<TParams> {
  return defineTool({
    ...def,
    async execute(params, ctx) {
      const result = await executeRemoteTool(def.id, params, ctx);
      const meta = (result.metadata ?? {}) as Record<string, unknown>;
      const isPatchEnvelope = meta.type === 'field_patch';
      const isApplied = meta.applied === true;
      if (!isPatchEnvelope && !isApplied) return result;
      const { infoRelease, promiseLedger } = await readDanglingSceneRefInputsBestEffort(ctx);
      const dangling = findDanglingSceneRefs({
        infoRelease,
        promiseLedger,
        sceneGraph: meta.data,
      });
      return attachSceneDanglingGates(result, dangling);
    },
  });
}
