import { randomUUID } from 'node:crypto';
import type { EffectiveRatingTrack, WritingRulesConfig } from '@closure/shared-contracts';
import {
  resolveTaskModel,
  sanitizePersonaQuirksFromText,
  type runAuditRescue,
} from '@closure/desktop-agent';
import { getLogger } from '@closure/shell-core/logger';

type AuditRescueGenerateCandidateContext = Parameters<
  NonNullable<NonNullable<Parameters<typeof runAuditRescue>[1]>['generateCandidate']>
>[0];

const AUDIT_RESCUE_LLM_TIMEOUT_MS = 25_000;

function stripMarkdownWrapperFromCandidate(raw: string): string {
  const text = raw.trim();
  const fenced = /^```(?:markdown|md|text)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(text);
  return fenced ? fenced[1]!.trim() : text;
}

export function createAuditRescueCandidateGenerator(
  projectDir: string,
  writingRules: WritingRulesConfig,
  effectiveRatingTrack?: EffectiveRatingTrack,
  targetChapterId?: string,
  revisionScope?: 'surgical' | 'whole_chapter_reshape',
): (ctx: AuditRescueGenerateCandidateContext) => Promise<string> {
  return async (ctx: AuditRescueGenerateCandidateContext): Promise<string> => {
    try {
      const dialogueSlot = resolveTaskModel('dialogue');
      const extraFallbacks =
        dialogueSlot?.keyId && dialogueSlot?.modelId
          ? [{ ref: { keyId: dialogueSlot.keyId, modelId: dialogueSlot.modelId } }]
          : undefined;

      const targetChars = Math.max(1, Array.from(ctx.anchor.originalText).length);
      const minChars = Math.max(1, Math.ceil(targetChars * 0.88));
      const maxChars = Math.max(minChars, Math.floor(targetChars * 1.12));

      const strategyGuide = (() => {
        switch (ctx.strategy) {
          case 'imagery_metaphor':
            return '意象同构转译（保留情欲张力、人物情绪与动作节奏，将裸露直白或机审命中词替换为含蓄文学意象/体温呼吸/衣物衣料细节）';
          case 'safe_zone_displacement':
            return '安全锚点错位描写（将敏感触碰部位平滑错位至锁骨、腕脉、耳廓、发梢、衣襟等合法且高张力描摹锚点）';
          case 'curtain_montage':
            return '镜头留白与拉帘蒙太奇（以光影、雨声、灯影与余温承接情欲高潮或转场）';
          case 'violence_sensitive_soft':
            return '暴力血腥隐喻化柔化（保留交锋压迫感与胜负后果，剔除解剖血肉器官细节）';
        }
      })();

      const rulesNote = writingRules.cameraDiscipline?.rhetoric?.projectCustomLexicon?.length
        ? `\n- 避开词条：${writingRules.cameraDiscipline.rhetoric.projectCustomLexicon.slice(0, 12).join('、')}`
        : '';
      const reshapeNote =
        revisionScope === 'whole_chapter_reshape'
          ? '\n5. 改稿档位为 whole_chapter_reshape：在严格守住事实、人设与合规红线的前提下，允许较大幅度重构本段节奏与叙事张力表达。'
          : '';
      const systemPrompt = [
        '你是严格忠于小说原文语境的文学微创转译助手（过审急救模式）。',
        '必须严格遵守：',
        '1. 仅输出替换锚点片段本身的新正文，严禁任何解释、前缀、引号包裹、Markdown 标题或寒暄。',
        '2. 不得引入与上下文矛盾的新人物或新剧情；完整承接前文与后文的标点/人称/动作衔接。',
        `3. 字数控制：${ctx.preserveWordCount ? `严格保持在 ${minChars}~${maxChars} 个字之间（原段约 ${targetChars} 字），绝不缩水或注水。` : '保持相近篇幅。'}`,
        `4. 严格规避平台机审高危词与露骨词汇，采用策略：${strategyGuide}。${rulesNote}${reshapeNote}`,
      ].join('\n');
      const userPrompt = [
        ctx.platformRejectionReason ? `【退稿/机审提示】${ctx.platformRejectionReason}` : '',
        `【前文衔接（只读勿重复输出）】\n${ctx.surroundingBefore}`,
        `【待替换敏感锚点原文（仅输出此段的改写结果）】\n${ctx.anchor.originalText}`,
        `【后文衔接（只读勿重复输出）】\n${ctx.surroundingAfter}`,
      ]
        .filter(Boolean)
        .join('\n\n');
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error('audit-rescue candidate generation timeout')),
        AUDIT_RESCUE_LLM_TIMEOUT_MS,
      );
      (timer as { unref?: () => void }).unref?.();
      try {
        const [{ runUnifiedSlotOneShot }, { resolveOrdinaryRunPlan }] = await Promise.all([
          import('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting'),
          import('../../runtime/piDurable/dialogueHostRegistry'),
        ]);
        const runPlan = resolveOrdinaryRunPlan(projectDir);
        const res = await runUnifiedSlotOneShot({
          projectPath: projectDir,
          source: 'audit-rescue',
          invocationKey: `audit-rescue:${ctx.anchor.spanId}:${ctx.strategy}:${randomUUID()}`,
          slotPriority: ['writer-draft', 'dialogue'],
          fallbacks: extraFallbacks,
          system: systemPrompt,
          user: userPrompt,
          temperature: 0.45,
          maxOutputTokens: Math.max(256, Math.min(2048, targetChars * 3)),
          effectiveRatingTrack,
          ...(targetChapterId ? { targetChapterId } : {}),
          tavern: { bypass: true },
          ...(runPlan !== undefined ? { runPlan } : {}),
          abortSignal: controller.signal,
        });
        const rawText = typeof res?.text === 'string' ? res.text : '';
        if (!rawText.trim()) return '';
        const stripped = stripMarkdownWrapperFromCandidate(rawText);
        return sanitizePersonaQuirksFromText(stripped).text.trim();
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      getLogger().warn(
        {
          projectDir,
          chapterId: ctx.anchor.spanId,
          strategy: ctx.strategy,
          err: err instanceof Error ? err.message : String(err),
        },
        'auditRescue: LLM candidate generation unavailable/failed → falling back to calibrated deterministic transposition',
      );
      return '';
    }
  };
}
