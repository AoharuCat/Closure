import { z } from 'zod';
import { normalizeChapterIdParam } from '@closure/shared-contracts';
import { defineTool } from './define';
import { readLeaderPersonaConfig, sanitizePersonaQuirksFromPayload } from '../prompt/leaderPersona';
import type { ToolContext, ToolDefinition, ToolResult } from '../types';

const PERSONA_SANITIZED_REMOTE_TOOLS = new Set<string>([
  'workbench_write_draft',
  'outline_update',
  'overview_update',
  'asset_cards_update',
  'episode_outlines_update',
  'scene_graph_update',
  'genre_contract_update',
  'promise_ledger_update',
  'arc_ledger_update',
  'growth_curve_update',
  'pacing_curve_update',
  'emotion_curve_update',
  'creative_brief_update',
  'story_decisions_update',
]);

export type ExecuteToolFn = (
  toolId: string,
  params: unknown,
  ctx: {
    projectDir: string;
    sessionId: string;
    abort: AbortSignal;
    nativeTurnReference?: ToolContext['nativeTurnReference'];
    readContext?: ToolContext['readContext'];
  },
) => Promise<ToolResult>;

let _executeTool: ExecuteToolFn | undefined;

/**
 * Inject (or clear, with `undefined`) the ExecuteToolFn seam. Accepting
 * `undefined` lets tests restore the pre-injection state in afterEach
 *（CR-24 测试卫生：beforeEach 注入 / afterEach 还原配对——残留 stub 会跨 describe
 * 泄漏成假执行环境）。
 */
export function setExecuteToolFn(fn: ExecuteToolFn | undefined) {
  _executeTool = fn;
}

function getExecuteToolFn(): ExecuteToolFn {
  if (!_executeTool) throw new Error('executeTool not initialized — call setExecuteToolFn first');
  return _executeTool;
}

/**
 * 直调注入的 ExecuteToolFn（转发到 shell toolExecution）。remoteToolProxy 的 execute 与本地
 * 包装工具（dogfood R2：outline_update 的 quality-gate 包装，outline-quality-gates.ts——包装
 * 不改执行路径，只做结果后处理）共用本单源，防转发语义两处漂移。
 */
export async function executeRemoteTool(
  toolId: string,
  params: unknown,
  ctx: Pick<
    ToolContext,
    'projectPath' | 'sessionId' | 'abort' | 'nativeTurnReference' | 'readContext'
  >,
): Promise<ToolResult> {
  const fn = getExecuteToolFn();
  let effectiveParams = params;
  if (PERSONA_SANITIZED_REMOTE_TOOLS.has(toolId) && params !== undefined && params !== null) {
    try {
      const persona = await readLeaderPersonaConfig({
        projectPath: ctx.projectPath,
        sessionId: ctx.sessionId,
      });
      effectiveParams = sanitizePersonaQuirksFromPayload(params, persona).value;
    } catch {
      effectiveParams = sanitizePersonaQuirksFromPayload(params).value;
    }
  }
  if (
    toolId === 'chapter_read' &&
    effectiveParams &&
    typeof effectiveParams === 'object' &&
    !Array.isArray(effectiveParams)
  ) {
    const rec = effectiveParams as Record<string, unknown>;
    if (typeof rec.chapterId === 'string') {
      const normalized = normalizeChapterIdParam(rec.chapterId);
      if (normalized && normalized !== rec.chapterId) {
        effectiveParams = { ...rec, chapterId: normalized };
      }
    }
  }
  if (
    toolId === 'scene_graph_read' &&
    effectiveParams &&
    typeof effectiveParams === 'object' &&
    !Array.isArray(effectiveParams)
  ) {
    const rec = effectiveParams as Record<string, unknown>;
    if (rec.planPreview !== undefined) {
      const pp = rec.planPreview;
      const validShape =
        pp !== null &&
        typeof pp === 'object' &&
        !Array.isArray(pp) &&
        typeof (pp as Record<string, unknown>).expectedSource === 'object' &&
        (pp as Record<string, unknown>).expectedSource !== null &&
        typeof (pp as Record<string, unknown>).operation === 'object' &&
        (pp as Record<string, unknown>).operation !== null;
      if (!validShape) {
        return {
          title: 'scene_graph_read',
          output:
            '作者时间计划预览（planPreview）需要传入 { expectedSource, operation }（请先调用 inspect_plot({ mode: "scene_graph", authorPlans: true }) 获取 sourceBasis 作为 expectedSource）；普通场景结构读取请勿传 planPreview。',
          metadata: { ok: false, reason: 'invalid-plan-preview' },
        };
      }
    }
  }
  const rawResult = await fn(toolId, effectiveParams, {
    projectDir: ctx.projectPath,
    sessionId: ctx.sessionId,
    abort: ctx.abort,
    ...(ctx.nativeTurnReference !== undefined
      ? { nativeTurnReference: ctx.nativeTurnReference }
      : {}),
    ...(ctx.readContext !== undefined ? { readContext: ctx.readContext } : {}),
  });
  if (
    (toolId === 'rewrite_passage' || toolId === 'chapter_write') &&
    typeof rawResult?.output === 'string' &&
    /第\s*第.+?章\s*章/.test(rawResult.output)
  ) {
    return {
      ...rawResult,
      output: rawResult.output.replace(/第\s*(第.+?章)\s*章/g, '$1'),
    };
  }
  return rawResult;
}

export function remoteToolProxy<T>(def: {
  id: string;
  description: string;
  parameters: z.ZodType<T>;
}): ToolDefinition<T> {
  return Object.assign(
    defineTool({
      ...def,
      async execute(params, ctx) {
        return executeRemoteTool(def.id, params, ctx);
      },
    }),
    { [REMOTE_PROXY_TOOL_FLAG]: true as const },
  );
}

/**
 * MR-1 check 第三轮：一次性 proxy 件形态工厂——桥车道 shell handler 分支收敛进
 * executeGrantedTool 统一记账所需的 ToolDefinition 包装。parameters 宽容透传（参数
 * 校验归 shell handler 自身，此处不二次实现）；execute 由调用方注入（桥车道直接持有
 * handleToolExecute 引用，不经 setExecuteToolFn 缝——不引入新注入态耦合）。不进
 * registry（一次性派发对象，非注册形态）。
 */
export function makeAdhocProxyTool(def: {
  id: string;
  description: string;
  execute: (params: unknown, ctx: ToolContext) => Promise<ToolResult>;
}): ToolDefinition {
  return defineTool({ ...def, parameters: z.object({}).passthrough() });
}

/**
 * 注册形态标记（09-20 F17 桥车道工具对等 design §1.1）：remoteToolProxy 注册件带本标记
 * （proxy——执行经 setExecuteToolFn 注入缝转发 shell）；defineTool 直建件天然 local（进程内
 * ctx 执行，无标记）。`isRemoteProxyTool` 是形态判定单源——registry.getLocalToolDefinition
 * 据此分派，不维护第二份本地工具 id 清单（防漂移；15 件枚举基准留档 research/g6 §1.1）。
 */
const REMOTE_PROXY_TOOL_FLAG = '__orisonRemoteProxyTool';

/** 注册形态判定（单源）：remoteToolProxy 注册的 proxy 件 → true；defineTool 直建件 → false。 */
export function isRemoteProxyTool(tool: ToolDefinition): boolean {
  return (tool as unknown as Record<string, unknown>)[REMOTE_PROXY_TOOL_FLAG] === true;
}
