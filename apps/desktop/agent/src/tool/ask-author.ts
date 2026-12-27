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
export const askAuthorParametersSchema = z
  .object({
    // CR-…-7：question 与 headline 同口径 trim——纯空白穿透 min(1) 即空题干卡复发（F-506
    // 相邻形态）。CR-…-8：三字段补长度上限（headline 40 对照）——防超长撑爆卡片与
    // 无界持久化载荷；上限从宽（正常一句话问题远不及）。
    question: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .describe(
        'Concise question for the author stating what is being decided; supports basic Markdown and real newlines (never double-escaped \\n\\n)',
      ),
    readContextChoices: z
      .array(readContextChoiceSchema)
      .min(1)
      .max(5)
      .optional()
      .describe(
        'Reading scope choices for verification or chapter writing. Each item has { episodeId, selection: { version: 1, hBoundary: "target-chapter" | "whole-book-author-plan", pov: "author" | "reader" | "character", includeTargetPublished?: boolean, characterSubjectId?: string, storyTime?: integer } }. ' +
          'Omit includeTargetPublished (or pass false) unless explicitly requesting published target-chapter coverage under a bounded reader/character perspective; only true enables it. ' +
          'For a brand-new book with zero written chapters, pass ONLY 1 choice: [{ episodeId, selection: { version: 1, hBoundary: "whole-book-author-plan", pov: "author" } }] (do NOT add a second "target-chapter" option that confuses the author). Once chapters exist, offer "whole-book-author-plan" or "target-chapter" as needed. episodeId must be an existing ID from episode_outlines.',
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
  })
  .superRefine((value, refineCtx) => {
    if (!value.candidates) return;
    const seen = new Set<string>();
    for (const candidate of value.candidates) {
      const key = candidate.headline.trim();
      if (seen.has(key)) {
        refineCtx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `候选方向句重复：「${key}」——候选必须是不同创作方向，不是同义变体`,
          path: ['candidates'],
        });
        return;
      }
      seen.add(key);
    }
  });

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
    'Ask the author a question and wait for their answer. For reading scope confirmation before verification or chapter writing, pass readContextChoices with items { episodeId, selection: { version: 1, hBoundary: "target-chapter" | "whole-book-author-plan", pov: "author" | "reader" | "character", includeTargetPublished?, characterSubjectId?, storyTime? } } (omit includeTargetPublished or set false unless explicitly requesting published target-chapter coverage for reader/character; for a brand-new book with zero written chapters, pass ONLY 1 option using hBoundary="whole-book-author-plan" and pov="author"; do not add a redundant "target-chapter" option. Once chapters exist, offer "whole-book-author-plan" or "target-chapter" as needed); only the author\'s explicit selection establishes the reading basis. For directional choices, provide 2-5 genuinely distinct candidates (headline, optional detail, optional axisTag); omit candidates for open-ended clarification questions. Calling this tool pauses until the author picks an option, writes an answer, or cancels; never answer on the author\'s behalf. For council discussion plans in regular chat, use workbench_plan_discussion instead.',
  parameters: askAuthorParametersSchema,
  async execute(params, ctx) {
    // R5-B R1（F-506）：执行入口校验——两车道 execute seam 均无通用参数校验（schema 此前
    // 只是给模型看的元数据），畸形参数在此被拦截并响亮自纠，不注册 pending（空题干卡在
    // 源头不可能产生）。失败走正常 ToolResult 非 throw、无「Error: 」前缀——mirror
    const parsed = askAuthorParametersSchema.safeParse(params);
    if (!parsed.success) {
      // CR-…-9：多错并存时合并前 3 条 issue——单条输出迫使模型多轮试错才能发现全部问题。
      const issuesSummary = parsed.error.issues
        .slice(0, 3)
        .map(
          (issue) => `${issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''}${issue.message}`,
        )
        .join('；');
      return {
        title: 'ask_author',
        output:
          `本次没有向作者提问（参数不合规，未创建提问卡）：${issuesSummary || '参数不符合 ask_author 的要求'}。` +
          '请修正后重新调用 ask_author：question 必须是一句话说清正在决定什么的问题（非空）；' +
          '方向选择问带 2-5 个互不相同的候选（每个候选 headline 一行）；开放澄清问省略 candidates；' +
          '若传 readContextChoices，每项须为 { episodeId, selection: { version: 1, hBoundary: "target-chapter" | "whole-book-author-plan", pov: "author" | "reader" | "character", includeTargetPublished?, characterSubjectId?, storyTime? } }（非显式请求目标章已发布内容时请省略 includeTargetPublished 或传 false）。',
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
          ? `${parsed.data.question}\n${contextQuestion.question}`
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
          output: `作者选择了候选 ${answer.index}：「${answer.text}」`,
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
