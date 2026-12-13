import { worldPatchAxisSchema } from '@closure/shared-contracts';
import { z } from 'zod';
import { getSession } from '../agent/session';
import { executeChainToolCall } from '../gateway';
import {
  amendWorldState,
  getFocusedWorldAmendmentBridge,
  type AmendmentSlice,
} from '../nodes/world-amender';
import { defineTool } from './define';
import { registry } from './registry';

const amendmentSliceParamSchema = z.object({
  id: z.string().min(1).describe('切面 id（例如 ep1:5）'),
  storyTime: z.number().int().describe('该切面对应的故事时间序号'),
  title: z.string().min(1).describe('切面标题'),
});

const requestWorldAmendmentParamsSchema = z.object({
  subjectId: z
    .string()
    .min(1)
    .describe('要修正的目标主体 id（须来自项目已登记的主体记录，勿用未登记的名字代替）'),
  problemDescription: z
    .string()
    .min(1)
    .describe(
      '状态与正文不符的具体说明（例如「第三章正文已写艾莉娜左肩中剑受伤，但当前状态仍显示毫发无伤」）',
    ),
  chapterId: z
    .string()
    .min(1)
    .optional()
    .describe('作为核对依据的已写章节 id（未直接提供 proseText 时必填，用于读取该章正文核对）'),
  proseText: z
    .string()
    .min(1)
    .optional()
    .describe('作为核对依据的章节正文或关键段落原文（省略时按 chapterId 自动读取该章正文）'),
  slice: amendmentSliceParamSchema
    .optional()
    .describe(
      '状态修正挂靠的故事时间切面（含 id、storyTime、title；省略时自动查询该主体关联的目标切面）',
    ),
  currentState: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('该主体当前的已知状态键值对象（省略时自动查询该主体当前状态）'),
  targetAxes: z
    .array(worldPatchAxisSchema)
    .min(1)
    .max(5)
    .optional()
    .describe(
      '可选：限定本次聚焦修补的五轴范围（physical/cognitive/emotional/relational/factional）',
    ),
});

function pickTargetSlice(rawSlices: unknown, chapterId?: string): AmendmentSlice | undefined {
  if (!Array.isArray(rawSlices)) return undefined;
  const valid: Array<AmendmentSlice & { episodeId?: string; chapterId?: string }> = [];
  for (const item of rawSlices) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (
      typeof rec.id === 'string' &&
      rec.id.trim().length > 0 &&
      typeof rec.storyTime === 'number' &&
      Number.isInteger(rec.storyTime) &&
      typeof rec.title === 'string' &&
      rec.title.trim().length > 0
    ) {
      valid.push({
        id: rec.id,
        storyTime: rec.storyTime,
        title: rec.title,
        ...(typeof rec.episodeId === 'string' ? { episodeId: rec.episodeId } : {}),
        ...(typeof rec.chapterId === 'string' ? { chapterId: rec.chapterId } : {}),
      });
    }
  }
  if (valid.length === 0) return undefined;
  if (chapterId) {
    for (let i = valid.length - 1; i >= 0; i--) {
      const c = valid[i]!;
      if (
        c.chapterId === chapterId ||
        c.episodeId === chapterId ||
        c.id === chapterId ||
        c.id.startsWith(`${chapterId}:`)
      ) {
        return { id: c.id, storyTime: c.storyTime, title: c.title };
      }
    }
  }
  const latest = valid[valid.length - 1]!;
  return { id: latest.id, storyTime: latest.storyTime, title: latest.title };
}

export const requestWorldAmendmentTool = defineTool({
  id: 'request_world_amendment',
  description:
    'Request a verified five-axis world-state correction for a subject (character, item, location, or faction) when written chapter prose contradicts or omits recorded state. Runs an in-memory dry-run against chapter prose and applies an undoable amendment overlay automatically in execution/auto mode (or returns a dry-run diff preview in suggest mode).',
  parameters: requestWorldAmendmentParamsSchema,
  async execute(params, ctx) {
    const session = getSession(ctx.sessionId);
    const permissionMode = session?.permissionMode ?? 'execution';
    const behaviorMode = session?.behaviorMode;
    const bridge = getFocusedWorldAmendmentBridge();

    if (bridge) {
      if (
        permissionMode === 'discussion' ||
        permissionMode === 'readonly' ||
        behaviorMode === 'discuss'
      ) {
        return {
          title: '请求修正世界状态',
          output:
            '当前处于只读或讨论模式，无法写入世界状态修正记录。如需修改，请切换到执行模式后再试。',
          metadata: {
            ok: false,
            mode: 'denied',
            persisted: false,
            subjectId: params.subjectId,
            reason: 'readonly-or-discuss-mode',
            summary: `${params.subjectId} · 非执行模式已跳过`,
          },
        };
      }
      const res = await bridge({
        projectPath: ctx.projectPath,
        sessionId: ctx.sessionId,
        permissionMode,
        ...(behaviorMode ? { behaviorMode } : {}),
        subjectId: params.subjectId,
        problemDescription: params.problemDescription,
        ...(params.chapterId ? { chapterId: params.chapterId } : {}),
        ...(params.proseText ? { proseText: params.proseText } : {}),
        ...(params.slice ? { slice: params.slice } : {}),
        ...(params.currentState ? { currentState: params.currentState } : {}),
        ...(params.targetAxes ? { targetAxes: params.targetAxes } : {}),
        ...(ctx.readContext !== undefined ? { readContext: ctx.readContext } : {}),
        abort: ctx.abort,
      });
      return {
        title: res.title,
        output: res.output,
        metadata: {
          ok: res.ok,
          mode: res.mode,
          persisted: res.persisted,
          subjectId: res.subjectId,
          ...(res.chapterId ? { chapterId: res.chapterId } : {}),
          ...(res.episodeId ? { episodeId: res.episodeId } : {}),
          ...(res.summary ? { summary: res.summary } : {}),
          ...(res.proposalId ? { proposalId: res.proposalId } : {}),
          ...(res.baseWorldSha256 ? { baseWorldSha256: res.baseWorldSha256 } : {}),
          ...(res.undoToken ? { undoToken: res.undoToken } : {}),
          ...(res.beforeWorldSha256 ? { beforeWorldSha256: res.beforeWorldSha256 } : {}),
          ...(res.afterWorldSha256 ? { afterWorldSha256: res.afterWorldSha256 } : {}),
          ...(res.appliedCount !== undefined
            ? { appliedCount: res.appliedCount, patchCount: res.appliedCount }
            : {}),
          ...(res.affectedSubjectIds ? { affectedSubjectIds: res.affectedSubjectIds } : {}),
          ...(res.diffs ? { diffs: res.diffs } : {}),
          ...(res.code ? { code: res.code } : {}),
          ...(res.reason ? { reason: res.reason } : {}),
          ...(res.diagnostics ? { diagnostics: res.diagnostics } : {}),
          ...(res.mode === 'committed'
            ? { decision: 'accept' }
            : res.mode === 'rejected'
              ? { decision: 'reject' }
              : {}),
        },
      };
    }

    if (
      permissionMode === 'discussion' ||
      permissionMode === 'readonly' ||
      permissionMode === 'suggest' ||
      behaviorMode === 'discuss'
    ) {
      return {
        title: '请求修正世界状态',
        output:
          '当前处于只读、讨论或建议模式，无法写入世界状态修正记录。如需修改，请切换到执行模式后再试。',
        metadata: {
          ok: false,
          persisted: false,
          subjectId: params.subjectId,
          reason: 'readonly-or-discuss-mode',
          summary: `${params.subjectId} · 非执行模式已跳过`,
        },
      };
    }

    let resolvedProse = params.proseText?.trim() ? params.proseText : undefined;
    if (!resolvedProse) {
      if (!params.chapterId) {
        return {
          title: '请求修正世界状态',
          output:
            '缺少核对依据：请提供 chapterId（目标章节 id）或直接提供 proseText（目标章节正文）。',
          metadata: {
            ok: false,
            persisted: false,
            subjectId: params.subjectId,
            reason: 'missing-chapter-or-prose',
            summary: `${params.subjectId} · 缺少章节依据`,
          },
        };
      }
      const chapterReadTool = registry.get('chapter_read');
      if (!chapterReadTool) {
        return {
          title: '请求修正世界状态',
          output: `无法读取章节 ${params.chapterId}：章节读取工具当前不可用，未修改任何世界状态。`,
          metadata: {
            ok: false,
            persisted: false,
            subjectId: params.subjectId,
            chapterId: params.chapterId,
            reason: 'chapter-read-unavailable',
            summary: `${params.subjectId} · 章节不可读`,
          },
        };
      }
      try {
        const readRes = await executeChainToolCall({
          tool: chapterReadTool,
          toolId: 'chapter_read',
          params: { chapterId: params.chapterId },
          ctx,
        });
        const readMeta = readRes.metadata as { ok?: boolean } | undefined;
        if (
          readMeta?.ok === false ||
          typeof readRes.output !== 'string' ||
          readRes.output.trim().length === 0 ||
          /^\s*error\b/i.test(readRes.output)
        ) {
          return {
            title: '请求修正世界状态',
            output: `无法读取章节 ${params.chapterId} 的有效正文，未修改任何世界状态。`,
            metadata: {
              ok: false,
              persisted: false,
              subjectId: params.subjectId,
              chapterId: params.chapterId,
              reason: 'prose-unavailable',
              summary: `${params.subjectId} · 正文不可用`,
            },
          };
        }
        resolvedProse = readRes.output;
      } catch {
        return {
          title: '请求修正世界状态',
          output: `读取章节 ${params.chapterId} 失败，未修改任何世界状态。`,
          metadata: {
            ok: false,
            persisted: false,
            subjectId: params.subjectId,
            chapterId: params.chapterId,
            reason: 'prose-unavailable',
            summary: `${params.subjectId} · 正文读取失败`,
          },
        };
      }
    }

    let resolvedState: Record<string, unknown> = params.currentState ?? {};
    if (!params.currentState) {
      const stateTool = registry.get('query_world_state');
      if (stateTool) {
        try {
          const stateRes = await executeChainToolCall({
            tool: stateTool,
            toolId: 'query_world_state',
            params: { subjectId: params.subjectId },
            ctx,
          });
          const stateMeta = stateRes.metadata as Record<string, unknown> | undefined;
          if (stateMeta?.ok !== false) {
            const candidate = stateMeta?.state ?? stateMeta?.narrativeState;
            if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
              resolvedState = candidate as Record<string, unknown>;
            }
          }
        } catch {
          /* Best-effort state lookup */
        }
      }
    }

    let resolvedSlice: AmendmentSlice | undefined = params.slice;
    if (!resolvedSlice) {
      const sliceTool = registry.get('query_world_slice');
      if (!sliceTool) {
        return {
          title: '请求修正世界状态',
          output: `未提供目标切面且世界切面查询工具不可用（主体 ${params.subjectId}），未修改任何世界状态。`,
          metadata: {
            ok: false,
            persisted: false,
            subjectId: params.subjectId,
            reason: 'slice-tool-unavailable',
            summary: `${params.subjectId} · 缺少目标切面`,
          },
        };
      }
      try {
        const sliceRes = await executeChainToolCall({
          tool: sliceTool,
          toolId: 'query_world_slice',
          params: { subjectIds: [params.subjectId] },
          ctx,
        });
        const sliceMeta = sliceRes.metadata as { ok?: boolean; slices?: unknown } | undefined;
        if (sliceMeta?.ok !== false) {
          resolvedSlice = pickTargetSlice(sliceMeta?.slices, params.chapterId);
        }
      } catch {
        resolvedSlice = undefined;
      }
      if (!resolvedSlice) {
        return {
          title: '请求修正世界状态',
          output: `未找到主体 ${params.subjectId} 可挂靠的故事时间切面，请显式传入 slice 或先提取目标章节状态。`,
          metadata: {
            ok: false,
            persisted: false,
            subjectId: params.subjectId,
            reason: 'slice-unavailable',
            summary: `${params.subjectId} · 未找到目标切面`,
          },
        };
      }
    }

    const result = await amendWorldState(
      {
        sessionId: ctx.sessionId,
        projectPath: ctx.projectPath,
        abort: ctx.abort,
        spawnDepth: ctx.spawnDepth,
        skillExecutor: ctx.skillExecutor,
        ...(ctx.nativeTurnReference !== undefined
          ? { nativeTurnReference: ctx.nativeTurnReference }
          : {}),
        ...(ctx.readContext !== undefined ? { readContext: ctx.readContext } : {}),
        ...(ctx.emitChildEvent !== undefined ? { emitChildEvent: ctx.emitChildEvent } : {}),
      },
      {
        subjectId: params.subjectId,
        problemDescription: params.problemDescription,
        currentState: resolvedState,
      },
      resolvedProse,
      resolvedSlice,
    );

    if (!result.decision) {
      return {
        title: '请求修正世界状态',
        output: `世界状态修正未能完成核对（主体 ${params.subjectId}）：状态修补代理暂不可用或返回格式无效，未改动任何世界状态。`,
        metadata: {
          ok: false,
          decision: null,
          persisted: false,
          subjectId: params.subjectId,
          slice: resolvedSlice,
          reason: 'amender-unavailable',
          summary: `${params.subjectId} · 未完成核对`,
        },
      };
    }

    if (result.decision.decision === 'reject') {
      return {
        title: '请求修正世界状态',
        output: `世界状态修正未通过核对（主体 ${params.subjectId}）：${result.decision.reason}（以正文为准，未改动世界状态）。`,
        metadata: {
          ok: true,
          decision: 'reject',
          persisted: false,
          subjectId: params.subjectId,
          slice: resolvedSlice,
          reason: result.decision.reason,
          amendmentPatches: [],
          summary: `${params.subjectId} · 驳回修正`,
        },
      };
    }

    if (result.persisted) {
      const count = result.decision.amendmentPatches.length;
      return {
        title: '请求修正世界状态',
        output: `已按正文核对并写入世界状态修正覆盖层（主体 ${params.subjectId}，切面 ${resolvedSlice.id}，共 ${count} 项）：${result.decision.reason}`,
        metadata: {
          ok: true,
          decision: 'accept',
          persisted: true,
          subjectId: params.subjectId,
          slice: resolvedSlice,
          reason: result.decision.reason,
          amendmentPatches: result.decision.amendmentPatches,
          patchCount: count,
          summary: `${params.subjectId} · 已修正 ${count} 项`,
        },
      };
    }

    if (result.decision.amendmentPatches.length === 0) {
      return {
        title: '请求修正世界状态',
        output: `世界状态核对一致（主体 ${params.subjectId}）：${result.decision.reason}（无需新增修正项）。`,
        metadata: {
          ok: true,
          decision: 'accept',
          persisted: false,
          subjectId: params.subjectId,
          slice: resolvedSlice,
          reason: result.decision.reason,
          amendmentPatches: [],
          patchCount: 0,
          summary: `${params.subjectId} · 无需修正`,
        },
      };
    }

    return {
      title: '请求修正世界状态',
      output: `世界状态修正已通过核对，但写入覆盖层未成功（主体 ${params.subjectId}）：${result.persistError ?? '写入通道未就绪'}。`,
      metadata: {
        ok: false,
        decision: 'accept',
        persisted: false,
        subjectId: params.subjectId,
        slice: resolvedSlice,
        reason: result.decision.reason,
        amendmentPatches: result.decision.amendmentPatches,
        ...(result.persistError ? { persistError: result.persistError } : {}),
        summary: `${params.subjectId} · 写入未完成`,
      },
    };
  },
});
