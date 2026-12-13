import type { ReusableAgentNodeContract, FeedbackArtifactKey } from '@closure/shared-contracts';
import { FEEDBACK_LEDGER_ARTIFACT_KEYS } from '@closure/shared-contracts';
import type { AgentNode, NodeResult, NodeRunInput } from '../contracts/run';
import { registry } from '../tool/registry';
import { executeChainToolCall } from '../gateway';
import { logger } from '../logger';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { currentChainNodeScope } from '../runtime/chainNodeScope';
import { getSession } from '../agent/session';
import type { SessionPermissionMode } from '../runtime/toolPolicy';
import { resolveEpisodeId } from './nodeArtifactHelpers';
import { settleChapterProseAndEvolution } from './postWriteEvolutionSettle';
import { SELF_REVISION_LESSONS_ARTIFACT_KEY } from './screenwritingProseAuditor';
import { settleConditionalFeedbackTtlAfterChapterSync } from '../writing-rules/conditionalFeedbackCompiler';

/** 节点产出 artifact key（链段 pass-through，mirror story.sync 非下游消费的 summary key）。 */
const FEEDBACK_LEDGER_NODE_KEY = 'feedback_ledger';

/**
 * 节点 id 单源——chapter-chain 链装配（CHAPTER_CHAIN_NODE_IDS + 装配行）与 workflow reExtractChapter
 * 的 standalone 过滤（链外重提取不产环终态输入，剔除该节点）两侧共用，防字面量漂移。
 */
export const FEEDBACK_LEDGER_NODE_ID = 'feedback-ledger-node' as const;

const FEEDBACK_LEDGER_CONTRACT: ReusableAgentNodeContract = {
  nodeId: FEEDBACK_LEDGER_NODE_ID,
  displayName: 'Feedback Ledger Node',
  inputSchemaName: 'feedbackLedgerInput',
  outputSchemaName: 'feedbackLedgerOutput',
  // graceful：requiredArtifactKeys=[]——三 artifact 任一缺也不阻断链（falsy 守卫跳过该 key）。
  // pause/abort/escalate 早停时 artifact 不全，列 required 会致 chainRunner blocked。
  requiredArtifactKeys: [],
  producedArtifactKeys: [FEEDBACK_LEDGER_NODE_KEY],
  sideEffects: ['persist_artifact'],
};

/**
 * 判 artifact 是否为可序列化对象（非 null/undefined/原始值/数组——payload 契约是 plain object）。
 * feedbackLedgerPayloadSchema = z.record(z.unknown()) 的 gross-shape 预检（serialize 前防腐）。
 */
function isSerializableObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * 构造 feedback-ledger 节点（纯代码，无 LLM generate，design §2.2）。
 *
 * run 流程：
 *  1. 解析 episodeId（从 chapter_brief_input，mirror emotion-verify / promise-emergence）。
 *  2. episodeId 缺 → 跳过全部写入 + warn（ledger 记录须关联 episode，无 episode 无法写）。
 *  3. 遍历 FEEDBACK_LEDGER_ARTIFACT_KEYS：读 run.artifacts[key]，falsy / 非对象 → 跳过（falsy 守卫）。
 *  4. 调 registry.get('feedback_ledger_write') 写 ledger（per-key，serialize 在 handler 侧 repository）。
 *  5. 产 feedback_ledger summary artifact（pass-through，非下游消费的 summary，mirror story.sync）。
 *
 * graceful：工具未注册 / 单 key 调用失败 → warn 继续（不阻断链，不丢其他 key）。
 */
function resolveSettlePermissionModeForRun(run: NodeRunInput['run']): SessionPermissionMode {
  const scope = currentChainNodeScope();
  const sid = scope?.effectSessionId;
  if (sid) {
    const mode = getSession(sid)?.permissionMode;
    if (mode) return mode;
  }
  const explicit = run.artifacts['session_permission_mode'];
  if (
    explicit === 'discussion' ||
    explicit === 'execution' ||
    explicit === 'readonly' ||
    explicit === 'suggest' ||
    explicit === 'auto'
  ) {
    return explicit;
  }
  return 'execution';
}

function resolveChapterTextAndIdForSettle(
  run: NodeRunInput['run'],
  episodeId: string | null,
): { chapterId: string; text: string } {
  const draft = (run.artifacts['draft.final'] ??
    run.artifacts['draft.initial'] ??
    run.artifacts['draft.revised']) as { chapterId?: unknown; text?: unknown } | undefined;
  const briefInput = run.artifacts['chapter_brief_input'] as { chapterId?: unknown } | undefined;
  const chapterId =
    (typeof draft?.chapterId === 'string' && draft.chapterId.trim()) ||
    (typeof briefInput?.chapterId === 'string' && briefInput.chapterId.trim()) ||
    episodeId ||
    run.runId;
  const text = typeof draft?.text === 'string' ? draft.text : '';
  return { chapterId, text };
}

export function createFeedbackLedgerNode(): AgentNode {
  return {
    contract: FEEDBACK_LEDGER_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const { run } = input;

      // ── 1. episodeId（本章 episode，mirror emotion-verify / promise-emergence）──
      const episodeId = resolveEpisodeId(run.artifacts['chapter_brief_input']);

      const settleTarget = resolveChapterTextAndIdForSettle(run, episodeId ?? null);
      const proseEvolution =
        run.projectPath && settleTarget.text.trim().length > 0
          ? await settleChapterProseAndEvolution({
              projectPath: run.projectPath,
              chapterId: settleTarget.chapterId,
              ...(episodeId ? { episodeId } : {}),
              text: settleTarget.text,
              permissionMode: resolveSettlePermissionModeForRun(run),
              allowAdult:
                typeof run.artifacts['allow_adult_track'] === 'boolean'
                  ? (run.artifacts['allow_adult_track'] as boolean)
                  : typeof (
                        run.artifacts['effective_rating_track'] as
                          | { allowAdult?: unknown }
                          | undefined
                      )?.allowAdult === 'boolean'
                    ? Boolean(
                        (run.artifacts['effective_rating_track'] as { allowAdult: boolean })
                          .allowAdult,
                      )
                    : undefined,
              lessonCandidates: Array.isArray(run.artifacts[SELF_REVISION_LESSONS_ARTIFACT_KEY])
                ? (run.artifacts[SELF_REVISION_LESSONS_ARTIFACT_KEY] as unknown[])
                : undefined,
            })
          : null;
      if (proseEvolution) {
        run.artifacts['post_write_evolution_settle'] = proseEvolution;
      }

      const permMode = resolveSettlePermissionModeForRun(run);
      const conditionalFeedbackTtl =
        (permMode === 'execution' || permMode === 'auto') && settleTarget.text.trim().length > 0
          ? settleConditionalFeedbackTtlAfterChapterSync({
              projectPath: run.projectPath,
              artifacts: run.artifacts,
              episodeId,
              chapterId: settleTarget.chapterId,
              reviewArtifact: run.artifacts['review.multi'] ?? run.artifacts['multi_review'],
            })
          : null;
      if (conditionalFeedbackTtl && conditionalFeedbackTtl.updatedRuleIds.length > 0) {
        run.artifacts['conditional_feedback_ttl_settle'] = conditionalFeedbackTtl;
      }

      if (!episodeId) {
        logger.warn(
          { projectPath: run.projectPath },
          'feedback-ledger-node: episodeId missing → skip all writes (ledger requires episode association)',
        );
        return {
          stateKey: FEEDBACK_LEDGER_NODE_KEY,
          artifact: {
            runId: run.runId,
            episodeId: null,
            written: [],
            ...(proseEvolution ? { proseEvolution } : {}),
            summary: 'skip: no episodeId',
          },
        };
      }

      // ── 2. feedback_ledger_write 工具可用性 ──
      const writeTool = registry.get('feedback_ledger_write');
      if (!writeTool) {
        // 测试环境 registry 空 / 未 registerBuiltinTools → 跳过写入（mirror fetchWorldPatchesViaTool graceful）。
        logger.warn(
          { episodeId },
          'feedback-ledger-node: feedback_ledger_write tool not registered → skip writes (chain continues)',
        );
        return {
          stateKey: FEEDBACK_LEDGER_NODE_KEY,
          artifact: {
            runId: run.runId,
            episodeId,
            written: [],
            ...(proseEvolution ? { proseEvolution } : {}),
            summary: 'skip: tool not registered',
          },
        };
      }

      // ── 3. 遍历三 key，falsy 守卫 + 逐 key 写 ledger ──
      const written: FeedbackArtifactKey[] = [];
      const failed: Array<{ artifactKey: FeedbackArtifactKey; reason: string }> = [];
      const unknown: FeedbackArtifactKey[] = [];
      for (const artifactKey of FEEDBACK_LEDGER_ARTIFACT_KEYS) {
        const artifact = run.artifacts[artifactKey];
        // falsy 守卫：pause/abort/escalate 早停时三 artifact 不全，缺则跳过该 key（不崩、不造假）。
        if (!isSerializableObject(artifact)) {
          continue;
        }
        try {
          const operation = currentNativeChapterOperation();
          const scope = currentChainNodeScope();
          if (!operation || operation.projectPath !== run.projectPath || !scope?.effectSessionId) {
            throw new Error('feedback-native-operation-context-required');
          }
          const result = await executeChainToolCall({
            tool: writeTool,
            toolId: 'feedback_ledger_write',
            params: { episodeId, artifactKey, payload: artifact },
            ctx: { ...operation.readToolContext(), sessionId: scope.effectSessionId },
            grant: { workflowId: 'chapter-chain', stage: 'feedback-ledger' },
          });
          if (result.metadata?.feedbackLedgerEffect === 'unknown') unknown.push(artifactKey);
          if (
            result.metadata?.ok !== true ||
            result.output.startsWith('Error:') ||
            result.metadata?.feedbackLedgerEffect === 'unknown'
          ) {
            const reason = result.metadata?.reason;
            const detail = result.metadata?.error;
            throw new Error(
              typeof reason === 'string'
                ? `feedback-ledger-write-not-confirmed:${reason}${typeof detail === 'string' ? `:${detail}` : ''}`
                : `feedback-ledger-write-not-confirmed:${result.output}`,
            );
          }
          written.push(artifactKey);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          failed.push({ artifactKey, reason });
          // 单 key 写入失败 → warn 继续（不丢其他 key，不阻断链，mirror 增强非硬约束哲学）。
          logger.warn(
            {
              episodeId,
              artifactKey,
              err: reason,
            },
            'feedback-ledger-node: feedback_ledger_write failed → skip this key (chain continues)',
          );
        }
      }

      // ── 4. 产 summary artifact（pass-through，非下游消费，mirror story.sync）──
      return {
        stateKey: FEEDBACK_LEDGER_NODE_KEY,
        artifact: {
          runId: run.runId,
          episodeId,
          written,
          failed,
          unknown,
          ...(proseEvolution ? { proseEvolution } : {}),
          summary: `${written.length}/${FEEDBACK_LEDGER_ARTIFACT_KEYS.length} artifacts persisted to feedback ledger`,
        },
      };
    },
  };
}
