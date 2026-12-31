import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineTool } from './define';
import { readContextChoiceSchema, READ_CONTEXT_QUESTION_PREFIX } from '@closure/shared-contracts';

/**
 * R5-B R1（F-506 空卡机械闸，2026-09-27）：ask_author 参数 schema 具名导出——execute 入口
 * safeParse 的单源（两车道〔loop.ts 派发 / 桥 agyBridge localTool 分派〕的 execute seam 均无
 * 通用校验层，畸形参数此前可穿透 register 产出空题干 pending = 无题干开放卡 + meta 4 字段
 * 残行〔question: undefined 被 JSON.stringify 丢键〕）。具名导出供测试直接引用，禁与 parameters
 * 字段漂移成两份。
 */
const READ_CONTEXT_CHOICES_DESCRIPTION =
  'Reading scope choices for verification or chapter writing. On Turn 1 when readContext is unbound, call ask_author with readContextChoices FIRST instead of batching story/plot/world read tools. ' +
  'Each item has { episodeId, selection: { version: 1, hBoundary: "target-chapter" | "whole-book-author-plan", pov: "author" | "reader" | "character", characterSubjectId?: string, storyTime?: integer } }. ' +
  'The UI renders localized option headlines by selection: ' +
  'whole-book outline and foreshadowing (whole-book-author-plan + author), ' +
  'prior written prose only (target-chapter + author), ' +
  'reader-visible published content only (target-chapter + reader), and ' +
  'selected character knowledge only (target-chapter + character). ' +
  'When offering multiple choices, put the current target chapter first as item 1; never place a next/future chapter ahead of the target chapter, and never generate choices with duplicate headlines. ' +
  'For a brand-new book with zero written chapters, pass ONLY 1 choice: [{ episodeId, selection: { version: 1, hBoundary: "whole-book-author-plan", pov: "author" } }] (do NOT add a second "target-chapter" option that confuses the author). Once chapters exist, offer "whole-book-author-plan" or "target-chapter" as needed. episodeId must be an existing ID from episode_outlines.';

/** Model-facing choice schema omitting `includeTargetPublished` so tool JSON schema never induces hallucinations. */
const { includeTargetPublished: _omitIncludeTargetPublished, ...advertisedSelectionShape } =
  readContextChoiceSchema.shape.selection.shape;
void _omitIncludeTargetPublished;
const askAuthorAdvertisedReadContextChoiceSchema = z
  .object({
    episodeId: readContextChoiceSchema.shape.episodeId,
    selection: z.object(advertisedSelectionShape).strict(),
  })
  .strict();

const askAuthorSharedShape = {
  // CR-…-7：question 与 headline 同口径 trim——纯空白穿透 min(1) 即空题干卡复发（F-506
  // 相邻形态）。CR-…-8：三字段补长度上限（headline 40 对照）——防超长撑爆卡片与
  // 无界持久化载荷；上限从宽（正常一句话问题远不及）。
  question: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .describe(
      'Concise question for the author stating what is being decided; supports basic Markdown and real newlines (never double-escaped \\n\\n). Never expose raw internal episode IDs (e.g. ep-10) in author-facing question copy; use natural chapter numbers or titles instead.',
    ),
  candidates: z
    .array(
      z.object({
        headline: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .describe(
            'Single-line plain-text option headline clearly distinguishing this creative direction (no Markdown or newlines)',
          ),
        detail: z
          .string()
          .max(500)
          .optional()
          .describe(
            'Optional 1-2 sentence explanation of consequences or direction to help the author decide',
          ),
        axisTag: z
          .string()
          .max(64)
          .optional()
          .describe('Optional short plain-text category tag for this decision axis'),
      }),
    )
    .min(2)
    .max(5)
    .optional()
    .describe(
      '2-5 genuinely distinct creative options; omit for open-ended clarification questions so the author can write freely',
    ),
};

export const askAuthorParametersSchema = z
  .object({
    question: askAuthorSharedShape.question,
    readContextChoices: z
      .array(readContextChoiceSchema)
      .min(1)
      .max(5)
      .optional()
      .describe(READ_CONTEXT_CHOICES_DESCRIPTION),
    candidates: askAuthorSharedShape.candidates,
  })
  .superRefine((value, refineCtx) => {
    value.readContextChoices?.forEach((choice, index) => {
      if (choice.selection.includeTargetPublished === true) {
        refineCtx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            '作者提问卡不支持开启包含目标章已发布内容（该选项仅限内部索引与图谱查询），请省略该字段或改为否',
          path: ['readContextChoices', index, 'selection', 'includeTargetPublished'],
        });
      }
    });
    const duplicateCandidate = findDuplicateCandidateHeadline(value.candidates);
    if (duplicateCandidate !== undefined) {
      refineCtx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `候选方向句重复：「${duplicateCandidate}」——候选必须是不同创作方向，不是同义变体`,
        path: ['candidates'],
      });
    }
  });

function findDuplicateCandidateHeadline(
  candidates: ReadonlyArray<{ headline: string }> | undefined,
): string | undefined {
  if (!candidates) return undefined;
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = candidate.headline.trim();
    if (seen.has(key)) return key;
    seen.add(key);
  }
  return undefined;
}

/**
 * Exposed tool parameter schema derived from `readContextChoiceSchema` without
 * `selection.includeTargetPublished` to prevent pink-elephant schema hallucination.
 * Runtime `execute()` still validates with `askAuthorParametersSchema` so full
 * `readContextSelectionSchema` refinements apply and injected `true` returns plain Chinese.
 */
const askAuthorAdvertisedParametersSchema = z
  .object({
    question: askAuthorSharedShape.question,
    readContextChoices: z
      .array(askAuthorAdvertisedReadContextChoiceSchema)
      .min(1)
      .max(5)
      .optional()
      .describe(READ_CONTEXT_CHOICES_DESCRIPTION),
    candidates: askAuthorSharedShape.candidates,
  })
  .superRefine((value, refineCtx) => {
    const duplicateCandidate = findDuplicateCandidateHeadline(value.candidates);
    if (duplicateCandidate !== undefined) {
      refineCtx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `候选方向句重复：「${duplicateCandidate}」——候选必须是不同创作方向，不是同义变体`,
        path: ['candidates'],
      });
    }
  });

/** Convert Zod validation issues to plain Chinese so raw paths/English errors never leak to authors. */
function formatAskAuthorIssue(issue: z.ZodIssue): string {
  const [root, second, third, fourth] = issue.path;
  if (root === 'question') {
    return '问题不能为空，且长度不能超过 1000 字';
  }
  if (root === 'candidates') {
    if (issue.code === z.ZodIssueCode.custom && /[\u4e00-\u9fff]/.test(issue.message)) {
      return issue.message;
    }
    const itemLabel = typeof second === 'number' ? `第 ${second + 1} 个候选` : '候选方向';
    if (third === 'headline') return `${itemLabel}的标题须为 1 到 40 字的非空单行文字`;
    if (third === 'detail') return `${itemLabel}的说明不能超过 500 字`;
    if (third === 'axisTag') return `${itemLabel}的标签不能超过 64 字`;
    return '候选方向需提供 2 到 5 个互不相同的选项；开放式提问请省略候选列表';
  }
  if (root === 'readContextChoices') {
    if (typeof second !== 'number') {
      return '阅读范围选项需提供 1 到 5 项';
    }
    const itemLabel = `第 ${second + 1} 项阅读范围`;
    if (third === 'episodeId') {
      return `${itemLabel}缺少有效的章节标识`;
    }
    if (third === 'selection') {
      if (
        fourth === 'includeTargetPublished' ||
        /published target|includeTargetPublished/i.test(issue.message)
      ) {
        return `${itemLabel}不能开启「包含目标章已发布内容」（作者提问卡不支持该开关，请直接省略，勿传 true）`;
      }
      if (fourth === 'pov' && /whole-book/i.test(issue.message)) {
        return `${itemLabel}选择「全书大纲规划」时，视角必须为作者视角`;
      }
      if (fourth === 'characterSubjectId' || /character.*(pov|subject)/i.test(issue.message)) {
        return `${itemLabel}在角色视角下必须提供稳定的角色编号，非角色视角请勿填写角色编号`;
      }
      if (
        fourth === 'ordinalDomainRef' ||
        fourth === 'ordinalPoint' ||
        /ordinal|registration/i.test(issue.message)
      ) {
        return `${itemLabel}的认知时间登记信息无效或未成对提供，普通提问请省略时间登记字段`;
      }
      if (fourth === 'hBoundary') {
        return `${itemLabel}的范围类型只支持 "target-chapter"（目标章）或 "whole-book-author-plan"（全书大纲规划）`;
      }
      if (fourth === 'pov') {
        return `${itemLabel}的视角只支持作者、读者或角色`;
      }
      if (fourth === 'version') {
        return `${itemLabel}的版本号必须为 1`;
      }
      if (fourth === 'storyTime') {
        return `${itemLabel}的故事时间须为整数`;
      }
      if (issue.code === z.ZodIssueCode.unrecognized_keys) {
        return `${itemLabel}包含不支持的多余字段，请只保留规定字段`;
      }
      return `${itemLabel}的筛选参数不合规，请按说明修正`;
    }
    if (issue.code === z.ZodIssueCode.unrecognized_keys) {
      return `${itemLabel}包含不支持的多余字段，请只保留章节标识和筛选参数`;
    }
    return `${itemLabel}参数不合规，请按说明修正`;
  }
  if (issue.path.length === 0) {
    if (issue.code === z.ZodIssueCode.invalid_type) {
      return '参数格式不正确，需要提供包含问题的对象';
    }
    if (issue.code === z.ZodIssueCode.unrecognized_keys) {
      return '参数包含不支持的多余字段';
    }
  }
  return '存在不符合要求的参数，请按工具说明修正后重试';
}

/**
 * 9.3 强制选择互动（task 09-22-e9-3 W2 / design §2.1）：方法论提问回路专用提问原语。
 *
 * 执行 = 向提问通道登记问题（挂起 promise）→ runLoop 阻塞在本工具上（必选不空过的结构面）
 * → 作者提交（选候选/自写）或中止运行 → 答案随工具结果回对话。D9 两态：方向选择问必带
 * 2-5 候选；开放澄清问省略 candidates = 开放必答（只等作者自写——硬凑候选 = 同义变体假选项）。
 * 结构校验（数量 [2,5] / headline 非空非超长〔CR-8：≤40 字，design §2.1 方向句一行〕/ 去重互异）
 * 在 R1 执行入口 safeParse 拦；「真不同」是语义判断归生成侧纪律（ADR-3 范式红线，不做机械校验）。
 */
export const askAuthorTool = defineTool({
  id: 'ask_author',
  description:
    'Ask the author a question and wait for their answer. On Turn 1 when readContext is unbound, call ask_author with readContextChoices FIRST rather than batching story/plot/world read tools. ' +
    'For reading scope confirmation before verification or chapter writing, pass readContextChoices with items { episodeId, selection: { version: 1, hBoundary: "target-chapter" | "whole-book-author-plan", pov: "author" | "reader" | "character", characterSubjectId?, storyTime? } } — UI option headlines map automatically by selection: ' +
    'whole-book outline and foreshadowing (whole-book-author-plan + author), prior written prose only (target-chapter + author), reader-visible published content only (target-chapter + reader), and selected character knowledge only (target-chapter + character). ' +
    'item 1 must prioritize the current target chapter — never place a next/future chapter before the target chapter, and never generate choices with duplicate headlines; for a brand-new book with zero written chapters, pass ONLY 1 option using hBoundary="whole-book-author-plan" and pov="author". Never expose raw internal episode IDs (e.g. ep-10) in author-facing question copy. Only the author\'s explicit selection establishes the reading basis. ' +
    "For directional choices, provide 2-5 genuinely distinct candidates (headline, optional detail, optional axisTag); omit candidates for open-ended clarification questions. Calling this tool pauses until the author picks an option, writes an answer, or cancels; never answer on the author's behalf. For council discussion plans in regular chat, use workbench_plan_discussion instead.",
  parameters: askAuthorAdvertisedParametersSchema,
  async execute(params, ctx) {
    // R5-B R1（F-506）：执行入口校验——两车道 execute seam 均无通用参数校验（schema 此前
    // 只是给模型看的元数据），畸形参数在此被拦截并响亮自纠，不注册 pending（空题干卡在
    // 源头不可能产生）。失败走正常 ToolResult 非 throw、无「Error: 」前缀——mirror
    const parsed = askAuthorParametersSchema.safeParse(params);
    if (!parsed.success) {
      // CR-…-9：多错并存时合并前 3 条 issue——单条输出迫使模型多轮试错才能发现全部问题。
      const issuesSummary = Array.from(new Set(parsed.error.issues.map(formatAskAuthorIssue)))
        .slice(0, 3)
        .join('；');
      return {
        title: 'ask_author',
        output:
          `本次没有向作者提问（参数不合规，未创建提问卡）：${issuesSummary || '参数不符合提问要求'}。` +
          '请修正后重新调用 ask_author：问题须为一句话说清正在决定什么（非空）；' +
          '方向选择问提供 2 到 5 个互不相同的候选（每个候选标题一行）；开放澄清问省略候选列表；' +
          '如需确认阅读范围，只需传章节编号与 { 版本号为 1、范围为 "target-chapter"（目标章）或 "whole-book-author-plan"（全书大纲规划）、视角为作者/读者/角色，可选角色编号或故事时间 }，不要开启目标章已发布内容开关（提问卡不支持该项，请直接省略）。',
      };
    }
    if (!ctx.questionChannel) {
      return {
        title: 'ask_author',
        output: '当前环境无法等待作者提交答案（提问通道未接入）。请改用普通对话直接向作者提问。',
      };
    }
    const questionId = `${parsed.data.readContextChoices ? READ_CONTEXT_QUESTION_PREFIX : ''}${randomUUID()}`;
    const contextQuestion = parsed.data.readContextChoices
      ? await (async () => {
          if (!ctx.nativeTurnReference || !ctx.skillExecutor?.publishReadContextQuestion)
            throw new Error('read-context-native-question-unavailable');
          return ctx.skillExecutor.publishReadContextQuestion(
            ctx.sessionId,
            params,
            parsed.data.readContextChoices!,
            questionId,
            ctx.nativeTurnReference,
          );
        })()
      : undefined;
    const answer = await ctx.questionChannel.register(
      ctx.sessionId,
      {
        questionId,
        question: contextQuestion
          ? parsed.data.question.trim() || contextQuestion.question
          : parsed.data.question,
        ...(contextQuestion
          ? {
              candidates: contextQuestion.candidates,
              readContextQuestion: contextQuestion.ref,
              readContextChoices: contextQuestion.choices,
              ...(contextQuestion.ordinalDomains !== undefined
                ? { ordinalDomains: contextQuestion.ordinalDomains }
                : {}),
            }
          : parsed.data.candidates
            ? { candidates: parsed.data.candidates }
            : {}),
        projectPath: ctx.projectPath,
        createdAt: Date.now(),
      },
      ctx.abort,
    );
    switch (answer.kind) {
      case 'candidate':
        return {
          title: 'ask_author',
          output: `作者选择了候选 ${answer.index + 1}：「${answer.text}」`,
          metadata: { authorAnswer: answer },
        };
      case 'write':
        return {
          title: 'ask_author',
          output: `作者自己写道：${answer.text}`,
          metadata: { authorAnswer: answer },
        };
      case 'aborted':
        return {
          title: 'ask_author',
          output:
            '本轮运行已被作者停止，这个提问没有收到答案。这是放弃本轮，不是跳过提问——答案缺口仍在，不要自行补答案。',
          metadata: { authorAnswer: answer },
        };
    }
  },
});
