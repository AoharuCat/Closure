import type { ReviewArtifact } from './chapter-nodes';
import type { ChapterImportanceAssessment } from '../tool/batch-signals';
import {
  POSTWRITE_CONSULTATION_LIMITS,
  executeChainDeepResearch,
  executeChainPlotCouncil,
  type ChainConsultationContext,
} from '../tool/chain-consultation-tools';

export interface PostWriteAuditConsultationDecision {
  hasDisputedBlock: boolean;
  shouldAutoPostWriteConsult: boolean;
  requested: NonNullable<ReviewArtifact['consultationRequests']>;
}

/**
 * Post-write 14-dimension review already carries full rubric evidence.
 * Auto-consultation after drafting fires ONLY on a disputed block during revision
 * or when the author explicitly set `force_on`; ordinary `revise` verdicts on
 * `high`/`critical` chapters never append unbounded researcher + council reruns.
 */
export function evaluatePostWriteAuditConsultationTrigger(args: {
  review: ReviewArtifact;
  importance: ChapterImportanceAssessment;
  revisionCount: number;
}): PostWriteAuditConsultationDecision {
  const requested = args.review.consultationRequests ?? [];
  const hasDisputedBlock =
    args.revisionCount >= 1 &&
    args.review.dimensions.some((d) => d.findings.some((f) => f.severity === 'block'));
  const shouldAutoPostWriteConsult =
    args.importance.mode !== 'off' && (args.importance.mode === 'force_on' || hasDisputedBlock);
  return { hasDisputedBlock, shouldAutoPostWriteConsult, requested };
}

export async function collectPostWriteAuditConsultationDossiers(args: {
  review: ReviewArtifact;
  importance: ChapterImportanceAssessment;
  revisionCount: number;
  episodeId?: string;
  draftText: string;
  consultCtx: ChainConsultationContext;
  abortSignal: AbortSignal;
}): Promise<string[]> {
  const { hasDisputedBlock, shouldAutoPostWriteConsult, requested } =
    evaluatePostWriteAuditConsultationTrigger({
      review: args.review,
      importance: args.importance,
      revisionCount: args.revisionCount,
    });
  if (!shouldAutoPostWriteConsult && requested.length === 0) return [];

  const consultationDossiers: string[] = [];
  const draftExcerpt = args.draftText.slice(0, 5000);
  const preliminaryFindingsSummary = args.review.dimensions
    .flatMap((d) =>
      d.findings.map((f) => `[${d.name}/${f.severity}] ${f.quote.slice(0, 80)} → ${f.explanation}`),
    )
    .slice(0, 12)
    .join('\n');

  const researchCap = {
    maxRounds: POSTWRITE_CONSULTATION_LIMITS.researchMaxRounds,
    timeoutMs: POSTWRITE_CONSULTATION_LIMITS.researchTimeoutMs,
  };
  const councilCap = {
    maxRounds: POSTWRITE_CONSULTATION_LIMITS.councilMaxRounds,
    timeoutMs: POSTWRITE_CONSULTATION_LIMITS.councilTimeoutMs,
  };

  let ranResearch = false;
  let ranCouncil = false;

  for (const req of requested) {
    if (req.kind === 'deep_research') {
      ranResearch = true;
      const r = await executeChainDeepResearch(
        {
          question: req.question,
          context: `写后审稿复核（episode=${args.episodeId}，焦点=${req.focus ?? 'general'}）`,
          knownFacts: preliminaryFindingsSummary || undefined,
          ...researchCap,
        },
        args.consultCtx,
        args.abortSignal,
      );
      if (r.ok && r.memo) {
        consultationDossiers.push(`### 链内研究员复核（针对：${req.question}）\n${r.memo}`);
      } else if (r.budgetExhausted) {
        consultationDossiers.push(`### 链内研究配额已尽（降级跳过：${req.question}）`);
      }
    } else if (req.kind === 'plot_council') {
      ranCouncil = true;
      const c = await executeChainPlotCouncil(
        {
          topic: req.question,
          draftExcerpt: `${draftExcerpt}\n\n【初审发现摘要】\n${preliminaryFindingsSummary}`,
          instruction: `审稿方对「${req.question}」拿不准，请三视角评估是刻意伏笔/张力留白还是真穿帮/OOC/不公平线索。`,
          ...councilCap,
        },
        args.consultCtx,
        args.abortSignal,
      );
      if (c.ok && c.resolution) {
        consultationDossiers.push(`### 剧情议会联合会诊（针对：${req.question}）\n${c.resolution}`);
      } else if (c.budgetExhausted) {
        consultationDossiers.push(`### 剧情议会配额已尽（降级跳过：${req.question}）`);
      }
    }
  }

  if (shouldAutoPostWriteConsult && !ranResearch) {
    const triggerLabel = hasDisputedBlock
      ? `第 ${args.revisionCount} 轮修订争议 block 环`
      : `显式强制深度复核（${args.importance.level}：${args.importance.reasons.join('、')}）`;
    const r = await executeChainDeepResearch(
      {
        question: `写后终审证据核查（${triggerLabel}）：对照前文与既有设定核验初审怀疑的连续性/伏笔/角色动机争议，区分「刻意伏笔/视角差」与「真正吃书穿帮」。`,
        knownFacts: preliminaryFindingsSummary || undefined,
        focus: 'continuity',
        ...researchCap,
      },
      args.consultCtx,
      args.abortSignal,
    );
    if (r.ok && r.memo) {
      consultationDossiers.push(`### 写后自动深度取证备忘（${triggerLabel}）\n${r.memo}`);
    }
  }

  if (shouldAutoPostWriteConsult && !ranCouncil) {
    const triggerLabel = hasDisputedBlock
      ? `第 ${args.revisionCount} 轮修订争议 block 环`
      : `显式强制深度复核（${args.importance.level}）`;
    const c = await executeChainPlotCouncil(
      {
        topic: `写后终审联合仲裁会诊（${triggerLabel}）：本章初审结论=${args.review.verdict}`,
        draftExcerpt: `${draftExcerpt}\n\n【初审总结与关键争议】\n${args.review.summary}\n${preliminaryFindingsSummary}`,
        instruction:
          '重点仲裁：① 初审标记的疑问是刻意伏笔/合理压迫感还是真破坏读者契约；② 人物心理与潜台词是否真正立住；③ 如需修订该优先保什么、改什么。',
        ...councilCap,
      },
      args.consultCtx,
      args.abortSignal,
    );
    if (c.ok && c.resolution) {
      consultationDossiers.push(`### 写后自动剧情议会仲裁决议（${triggerLabel}）\n${c.resolution}`);
    }
  }

  return consultationDossiers;
}
