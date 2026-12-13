import { findDanglingSceneRefs, type DanglingSceneRef } from '@closure/shared-contracts';
import { executeRemoteTool } from './remote';

// ── task 09-23-e9-followup-fixes W2 战线 C：悬空引用读通道 + 人话清单 ──
//
// 检测本体 findDanglingSceneRefs 在 shared-contracts（findDangling* 家族纯函数）；本模块是
// agent 侧的两个消费接线（helper 复用单源，两站点共享防漂移）：
// 1. 读通道（readDanglingSceneRefInputsBestEffort）：经 executeRemoteTool 读三个 field 现值
//    （info_release_map_read / query_promise / scene_graph_read——shell handler schema 解析后
//    的 JSON 输出），mirror outline-quality-gates readCurrentOutlineBestEffort 的 best-effort
//    读哲学：读失败 → null → 检测跳过该 field，绝不阻断调用方主路径（派发/写工具包装）。
// 2. 人话清单（formatDanglingRefsList）：检测结果的规划员可读形态——buildStoryPlannerVars 的
//    danglingRefs var 值。空悬空 =「无待对齐引用」（恒供 key 防 renderTemplate missing-var
//    warn，mirror styleBrief 先例：空串是合法替换）。

/** 读 remote 只读工具 → output 的 JSON 解析值（best-effort：空文案/非 JSON/抛错 → null）。 */
async function readRemoteJsonBestEffort(
  toolId: string,
  ctx: { projectPath: string; sessionId: string; abort: AbortSignal },
): Promise<unknown> {
  try {
    const result = await executeRemoteTool(toolId, {}, ctx);
    if (typeof result.output !== 'string' || result.output.trim() === '') return null;
    try {
      return JSON.parse(result.output);
    } catch {
      return null; // 中文提示文案形态（空 field / corrupt 拒读）→ 当读失败，不判
    }
  } catch {
    return null; // 读通道不可用（seam 未注入 / shell 拒绝）→ 不阻断调用方主路径
  }
}

/**
 * 读悬空检测三输入（best-effort 并行）：info_release_map + promise_registry + scene_graph。
 * 任一读失败 → null → findDanglingSceneRefs 跳过该 field（sceneGraph null = 整体不判，防假阳性）。
 */
export async function readDanglingSceneRefInputsBestEffort(ctx: {
  projectPath: string;
  sessionId: string;
  abort: AbortSignal;
}): Promise<{ infoRelease: unknown; promiseLedger: unknown; sceneGraph: unknown }> {
  const [infoRelease, promiseLedger, sceneGraph] = await Promise.all([
    readRemoteJsonBestEffort('info_release_map_read', ctx),
    readRemoteJsonBestEffort('query_promise', ctx),
    readRemoteJsonBestEffort('scene_graph_read', ctx),
  ]);
  return { infoRelease, promiseLedger, sceneGraph };
}

/** dispatch_story_planner 派发前组合读 + 检测（danglingRefs var 数据源）。 */
export async function readDanglingSceneRefItemsBestEffort(ctx: {
  projectPath: string;
  sessionId: string;
  abort: AbortSignal;
}): Promise<DanglingSceneRef[]> {
  const inputs = await readDanglingSceneRefInputsBestEffort(ctx);
  return findDanglingSceneRefs(inputs);
}

// cap 家族口径 mirror dispatch-planners DOC_FIELD_VAR_MAX_CHARS（清单形态天然小，cap 只是
// 预算保护底线——两常量分置防循环 import，值同源注释互指）。
const DANGLING_REFS_VAR_MAX_CHARS = 20000;
const DANGLING_REFS_TRUNCATION_NOTE = `\n…（已截断，仅保留前 ${DANGLING_REFS_VAR_MAX_CHARS} 字符）`;

/**
 * UTF-16 代理对安全切片：切点前一位若是高代理项（0xD800-0xDBFF，emoji 类增补字符的前半），
 * 回退一位少切——否则切出孤立代理项进 LLM payload / JSONL（非法 UTF-16 序列）。
 */
function sliceSafe(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** 意图轨 field 的人话名（var 清单与 Warn 段共用口径）。 */
export function danglingFieldLabel(field: DanglingSceneRef['field']): string {
  return field === 'info_release_map' ? '信息释放计划' : '读者债（promise 台账）';
}

/** 条目语义短摘一行（var 清单与 Warn 段共用口径——scene-graph-dangling-gates.ts 同一实现复用本导出，勿再镜像）。 */
export function noteSnippet(note: string | undefined): string {
  if (note === undefined) return '';
  const t = note.trim().replace(/\s+/g, ' ');
  return t.length === 0 ? '' : `（${t.length > 60 ? `${sliceSafe(t, 60)}…` : t}）`;
}

/**
 * 检测结果 → 规划员人话清单（danglingRefs var 值）。
 * 每条：哪个 field、条目锚（ownerHint）、占位 id、语义短摘一句；空悬空 =「无待对齐引用」。
 */
export function formatDanglingRefsList(items: DanglingSceneRef[]): string {
  if (items.length === 0) return '无待对齐引用';
  const lines = items.map(
    (d) =>
      `- [${danglingFieldLabel(d.field)}] 条目「${d.ownerHint}」用的占位场景 id「${d.refId}」还没有对应真场景${noteSnippet(d.note)}`,
  );
  const text = lines.join('\n');
  if (text.length <= DANGLING_REFS_VAR_MAX_CHARS) return text;
  return `${sliceSafe(text, DANGLING_REFS_VAR_MAX_CHARS)}${DANGLING_REFS_TRUNCATION_NOTE}`;
}
