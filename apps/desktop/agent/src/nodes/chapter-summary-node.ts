import type { ReusableAgentNodeContract } from '@closure/shared-contracts';
import type { AgentNode, NodeResult, NodeRunInput } from '../contracts/run';
import type { ToolContext } from '../types';
import { registry } from '../tool/registry';
import { executeChainToolCall } from '../gateway';
import { logger } from '../logger';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { resolveEpisodeId } from './nodeArtifactHelpers';

/** 节点产出 artifact key（链段 pass-through 计数形态，mirror feedback_ledger 非 downstream 硬依赖）。 */
const CHAPTER_SUMMARY_NODE_KEY = 'chapter_summary_result';

const CHAPTER_SUMMARY_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'chapter-summary-node',
  displayName: 'Chapter Summary Node',
  inputSchemaName: 'chapterSummaryInput',
  outputSchemaName: 'chapterSummaryResult',
  // graceful：requiredArtifactKeys=[]——chapter_brief_input 缺 / episodeId 缺不阻断链（跳过物化）。
  // pause/abort/escalate 早停时 artifact 不全，列 required 会致 chainRunner blocked。
  requiredArtifactKeys: [],
  producedArtifactKeys: [CHAPTER_SUMMARY_NODE_KEY],
  // 写 closure_chapter_summary / closure_world_checkpoint 派生表（DB 副作用）；'persist_artifact'
  // 是枚举内最接近的（无 'write_db' 项，mirror world-merge-node WORLD_MERGE_CONTRACT 注释）。
  sideEffects: ['persist_artifact'],
};

/** materialize handler metadata 的最小 shape 预检（graceful 解析，坏 metadata 降级 reason 记录）。 */
function asMetadata(v: unknown): Record<string, unknown> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  return v as Record<string, unknown>;
}

/**
 * 构造 chapter-summary 节点（纯代码，无 LLM generate，design §2 物化流）。
 *
 * run 流程：
 *  1. 解析 episodeId（从 chapter_brief_input，mirror feedback-ledger / world-extractor）。
 *  2. episodeId 缺 → 跳过物化 + warn（summary 须关联 episode，无 episode 无法物化）。
 *  3. registry.get('materialize_chapter_summary')；未注册 → 跳过 + warn（测试环境 registry 空）。
 *  4. execute({episodeId})（handler 从 projectDir 解析 projectId；参数 schema = shared-contracts
 *     materializeChapterSummaryRequestSchema 单源）。
 *  5. 产 chapter_summary_result artifact（计数形态：episodeId / ok / tokenEstimate / truncated /
 *     checkpointCount / degradedNote? / 失败 reason——消费方据 ok:false 降级，不阻断下游）。
 */
export interface ChapterSummaryNodeDeps {
  /** Standalone E-segment (e.g. reExtractChapter) parent session id when no NativeChapterOperation is active. */
  sessionId?: string;
  /** Optional abort signal for standalone E-segment execution. */
  signal?: AbortSignal;
}

export function createChapterSummaryNode(deps?: ChapterSummaryNodeDeps): AgentNode {
  return {
    contract: CHAPTER_SUMMARY_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const { run } = input;

      // ── 1. episodeId（本章 episode，mirror feedback-ledger / world-extractor）──
      const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);
      if (!episodeId) {
        logger.warn(
          { projectPath: run.projectPath },
          'chapter-summary-node: episodeId missing → skip materialization (summary requires episode association)',
        );
        return {
          stateKey: CHAPTER_SUMMARY_NODE_KEY,
          artifact: {
            runId: run.runId,
            episodeId: null,
            ok: false,
            reason: 'no_episodeId',
            summary: 'skip: no episodeId',
          },
        };
      }

      // ── 2. materialize_chapter_summary 工具可用性 ──
      const tool = registry.get('materialize_chapter_summary');
      if (!tool) {
        // 测试环境 registry 空 / 未 registerBuiltinTools → 跳过物化（mirror fetchWorldPatchesViaTool graceful）。
        logger.warn(
          { episodeId },
          'chapter-summary-node: materialize_chapter_summary tool not registered → skip materialization (chain continues)',
        );
        return {
          stateKey: CHAPTER_SUMMARY_NODE_KEY,
          artifact: {
            runId: run.runId,
            episodeId,
            ok: false,
            reason: 'tool_not_registered',
            summary: 'skip: tool not registered',
          },
        };
      }

      // ── 3. 调工具物化（handler：db + project.yaml 组装 → 纯函数汇编 → WAL 事务 upsert）──
      try {
        const operation = currentNativeChapterOperation();
        let toolCtx: ToolContext;
        if (operation) {
          if (operation.projectPath !== run.projectPath)
            throw new Error('native-chapter-summary-operation-required');
          toolCtx = operation.readToolContext();
        } else if (deps?.sessionId) {
          // 链外 standalone E 段（如 reExtractChapter）：无 NativeChapterOperation，复用显式注入的父 sessionId + signal。
          toolCtx = {
            projectPath: run.projectPath,
            sessionId: deps.sessionId,
            abort: deps.signal ?? new AbortController().signal,
          };
        } else {
          throw new Error('native-chapter-summary-operation-required');
        }
        const result = await executeChainToolCall({
          tool,
          toolId: 'materialize_chapter_summary',
          params: { episodeId },
          ctx: toolCtx,
          grant: { workflowId: 'chapter-chain', stage: 'chapter-summary' },
        });
        const meta = asMetadata(result.metadata);
        // handler 成功形：metadata {ok:true, episodeId, tokenEstimate, truncated, checkpointCount, summary}；
        // graceful 失败形：{ok:false, reason, error?}（invalid_params / project_not_registered / materialize_failed）。
        if (meta && meta.ok === true) {
          const summaryMeta = asMetadata(meta.summary);
          return {
            stateKey: CHAPTER_SUMMARY_NODE_KEY,
            artifact: {
              runId: run.runId,
              episodeId,
              ok: true,
              tokenEstimate: typeof meta.tokenEstimate === 'number' ? meta.tokenEstimate : 0,
              truncated: meta.truncated === true,
              checkpointCount: typeof meta.checkpointCount === 'number' ? meta.checkpointCount : 0,
              ...(summaryMeta && typeof summaryMeta.degradedNote === 'string'
                ? { degradedNote: summaryMeta.degradedNote }
                : {}),
              summary: `materialized ${episodeId}`,
            },
          };
        }
        // ok:false / metadata 缺 → warn + 降级记录（不破链，mirror world-merge writeErrors 模式）。
        const reason = meta && typeof meta.reason === 'string' ? meta.reason : 'unknown';
        const detail = meta && typeof meta.error === 'string' ? `: ${meta.error}` : '';
        logger.warn(
          { episodeId, reason },
          `chapter-summary-node: materialize returned ok=false (${reason}) → degraded (chain continues)`,
        );
        return {
          stateKey: CHAPTER_SUMMARY_NODE_KEY,
          artifact: {
            runId: run.runId,
            episodeId,
            ok: false,
            reason: `handler_${reason}${detail}`,
            summary: `degraded: ${reason}`,
          },
        };
      } catch (err) {
        // execute 抛错（IPC 失败 / 未初始化）→ warn + 降级记录（增强非硬约束，链不破）。
        const msg = err instanceof Error ? err.message : String(err);
        logger.warn(
          { episodeId, err: msg },
          'chapter-summary-node: materialize_chapter_summary failed → degraded (chain continues)',
        );
        return {
          stateKey: CHAPTER_SUMMARY_NODE_KEY,
          artifact: {
            runId: run.runId,
            episodeId,
            ok: false,
            reason: `execute_failed: ${msg}`,
            summary: `degraded: ${msg}`,
          },
        };
      }
    },
  };
}
