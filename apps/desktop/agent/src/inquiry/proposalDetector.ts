import {
  deepInquiryProposalPayloadSchema,
  type DeepInquiryProposalPayload,
} from '@closure/shared-contracts';

export const DEEP_INQUIRY_PROPOSAL_OPEN_TAG = '<DEEP_INQUIRY_PROPOSAL>' as const;
export const DEEP_INQUIRY_PROPOSAL_CLOSE_TAG = '</DEEP_INQUIRY_PROPOSAL>' as const;

// Negative lookahead prevents an unclosed inline `<DEEP_INQUIRY_PROPOSAL>` mention in prose
// from greedily swallowing surrounding text up to a later real proposal block's closing tag.
const PROPOSAL_BLOCK_REGEX =
  /<DEEP_INQUIRY_PROPOSAL>((?:(?!<DEEP_INQUIRY_PROPOSAL>)[\s\S])*?)<\/DEEP_INQUIRY_PROPOSAL>/gi;
const CODE_FENCE_WRAPPER_REGEX = /^\s*```(?:json|jsonc)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i;

export type DeepInquirySlashIntent =
  | {
      kind: 'research';
      topic: string;
      raw: string;
    }
  | {
      kind: 'read';
      targetDoc: string;
      focusPrompt?: string;
      raw: string;
    };

export interface ExtractedDeepInquiryProposals {
  /** 剥离全部 `<DEEP_INQUIRY_PROPOSAL>...</DEEP_INQUIRY_PROPOSAL>` 块后的干净 Markdown 正文。 */
  cleanMarkdown: string;
  /** 按出现顺序提取并通过 Zod Schema 强校验的轻量提议载荷。 */
  proposals: DeepInquiryProposalPayload[];
  /** 因 JSON 畸形或 Schema 不匹配而被 fail-safe 静默忽略的提议块计数。 */
  ignoredCount: number;
}

/**
 * 解析作者在对话输入框输入的 `/research <topic>` 或 `/read <doc> [focusPrompt]` 斜杠意图。
 * 仅在整条输入以 `/research` 或 `/read` 独立词边界打头且参数非空时命中；普通聊天或 `/skill` 返回 undefined。
 */
export function parseDeepInquirySlashIntent(content: string): DeepInquirySlashIntent | undefined {
  if (typeof content !== 'string') return undefined;
  const trimmed = content.trim();
  if (!trimmed.startsWith('/')) return undefined;

  const researchMatch = /^\/research(?:\s+)([\s\S]+)$/i.exec(trimmed);
  if (researchMatch) {
    const topic = researchMatch[1]!.trim();
    if (!topic) return undefined;
    return {
      kind: 'research',
      topic,
      raw: content,
    };
  }

  const readMatch = /^\/read(?:\s+)([\s\S]+)$/i.exec(trimmed);
  if (readMatch) {
    const body = readMatch[1]!.trim();
    if (!body) return undefined;

    // 支持引号包裹含空格的文档路径/书名：`/read "materials/setting book.pdf" 重点看第三章`
    const quotedMatch = /^(?:"([^"]+)"|'([^']+)'|「([^」]+)」|《([^》]+)》)(?:\s+([\s\S]+))?$/.exec(
      body,
    );
    if (quotedMatch) {
      const targetDoc = (
        quotedMatch[1] ??
        quotedMatch[2] ??
        quotedMatch[3] ??
        quotedMatch[4] ??
        ''
      ).trim();
      if (!targetDoc) return undefined;
      const focusPrompt = quotedMatch[5]?.trim() || undefined;
      return {
        kind: 'read',
        targetDoc,
        ...(focusPrompt ? { focusPrompt } : {}),
        raw: content,
      };
    }

    // 非引号形式：首个空白分隔 token 为文档标识，后续文本（如有）作为精读关注点
    const firstSpaceIdx = body.search(/\s/);
    if (firstSpaceIdx === -1) {
      return {
        kind: 'read',
        targetDoc: body,
        raw: content,
      };
    }
    const targetDoc = body.slice(0, firstSpaceIdx).trim();
    const focusPrompt = body.slice(firstSpaceIdx + 1).trim() || undefined;
    if (!targetDoc) return undefined;
    return {
      kind: 'read',
      targetDoc,
      ...(focusPrompt ? { focusPrompt } : {}),
      raw: content,
    };
  }

  return undefined;
}

/**
 * 为 `/research <topic>` 或 `/read <doc>` 斜杠输入构造本轮模型辅助提示块（不污染落盘用户原话）。
 */
export function buildSlashIntentAugmentation(intent: DeepInquirySlashIntent): string {
  if (intent.kind === 'research') {
    return [
      '',
      '[系统斜杠意图辅助 · /research]',
      `作者通过显式斜杠指令请求围绕课题「${intent.topic}」发起深度创作推演（InquiryGraph v20）。`,
      '请先用简明自然语言梳理该课题的核心拆解方向（2-4 点），并在回复最末尾另起一行输出规范的轻量提议块，供界面渲染一键启动卡片（切勿省掉闭合标签）：',
      `${DEEP_INQUIRY_PROPOSAL_OPEN_TAG}{"proposalId":"prop-research-1","title":"课题简短标题","reasonSummary":"为何适合开启多视角深度推演与红队核验","rootQuestion":${JSON.stringify(intent.topic)},"scenarioId":"worldbuilding","genrePreset":"auto","estimatedMinutes":5,"suggestedSisters":4}${DEEP_INQUIRY_PROPOSAL_CLOSE_TAG}`,
    ].join('\n');
  }

  const rootQuestion = intent.focusPrompt
    ? `围绕文档《${intent.targetDoc}》开展深度共读：${intent.focusPrompt}`
    : `对文档《${intent.targetDoc}》开展结构化深度共读（/read 8 动作精读）`;
  return [
    '',
    '[系统斜杠意图辅助 · /read]',
    `作者通过显式斜杠指令请求对文档「${intent.targetDoc}」启动深度共读（/read）${intent.focusPrompt ? `，关注重点：${intent.focusPrompt}` : ''}。`,
    '请先简短回应共读切入建议，并在回复最末尾另起一行输出规范的轻量提议块，供界面渲染一键进入共读工作台卡片：',
    `${DEEP_INQUIRY_PROPOSAL_OPEN_TAG}{"proposalId":"prop-read-1","title":${JSON.stringify(`精读：${intent.targetDoc}`)},"reasonSummary":"启动带页码锚定的 8 动作深度共读","rootQuestion":${JSON.stringify(rootQuestion)},"scenarioId":"deep-read","genrePreset":"auto","estimatedMinutes":4,"suggestedSisters":2,"relatedDocsCount":1,"docIds":[${JSON.stringify(intent.targetDoc)}]}${DEEP_INQUIRY_PROPOSAL_CLOSE_TAG}`,
  ].join('\n');
}

/**
 * 将合法的 `DeepInquiryProposalPayload` 序列化为规范 `<DEEP_INQUIRY_PROPOSAL>{JSON}</DEEP_INQUIRY_PROPOSAL>` 文本块。
 */
export function formatDeepInquiryProposalBlock(payload: DeepInquiryProposalPayload): string {
  const validated = deepInquiryProposalPayloadSchema.parse(payload);
  return `${DEEP_INQUIRY_PROPOSAL_OPEN_TAG}${JSON.stringify(validated)}${DEEP_INQUIRY_PROPOSAL_CLOSE_TAG}`;
}

/**
 * 安全解析并剥离 Markdown 文本中的 `<DEEP_INQUIRY_PROPOSAL>{JSON}</DEEP_INQUIRY_PROPOSAL>` 轻量提议块。
 * - 支持单个或多个提议块，兼容块内可选 ```json 代码围栏包裹；
 * - Fail-safe：任何畸形 JSON、截断内容或不符合 `deepInquiryProposalPayloadSchema` 的块均被安全忽略并从展示正文中剥离，绝不抛错崩流。
 */
export function extractDeepInquiryProposals(markdown: string): ExtractedDeepInquiryProposals {
  if (typeof markdown !== 'string' || markdown.length === 0) {
    return { cleanMarkdown: '', proposals: [], ignoredCount: 0 };
  }
  if (!markdown.toLowerCase().includes('<deep_inquiry_proposal>')) {
    return { cleanMarkdown: markdown, proposals: [], ignoredCount: 0 };
  }

  const proposals: DeepInquiryProposalPayload[] = [];
  let ignoredCount = 0;

  const stripped = markdown.replace(PROPOSAL_BLOCK_REGEX, (_fullMatch, rawBody: string) => {
    const trimmedBody = rawBody.trim();
    const unfencedMatch = CODE_FENCE_WRAPPER_REGEX.exec(trimmedBody);
    const jsonCandidate = (unfencedMatch ? unfencedMatch[1]! : trimmedBody).trim();
    if (!jsonCandidate) {
      ignoredCount += 1;
      return '';
    }
    try {
      const parsedJson: unknown = JSON.parse(jsonCandidate);
      const validated = deepInquiryProposalPayloadSchema.safeParse(parsedJson);
      if (validated.success) {
        proposals.push(validated.data);
      } else {
        ignoredCount += 1;
      }
    } catch {
      ignoredCount += 1;
    }
    return '';
  });

  const cleanMarkdown = stripped.replace(/\n{3,}/g, '\n\n').trim();

  return {
    cleanMarkdown,
    proposals,
    ignoredCount,
  };
}

/**
 * 注入 Leader 系统提示词的深度推演 / 日常拆卡看板 / 深度共读三层智能触达指引。
 */
export function buildDeepInquiryProtocolSegment(options?: { creationMode?: boolean }): string {
  const creationEmphasis = options?.creationMode
    ? '（当前已开启「创作模式」：面对复杂世界观设定完备度体检、跨卷大纲分歧推演、多阵营利益死局、双轨心理拉扯或冷门 IP 硬核考据时，积极评估是否附上 `<DEEP_INQUIRY_PROPOSAL>` 供作者一键升格深度推演）'
    : '（日常对话默认零打扰：仅在确实遇到多源深度考据、跨卷级设定/路线分歧推演、长篇文献深度精读，或作者显式输入 `/research`、`/read` 时附上提议块）';

  return [
    '深度创作推演与日常并行看板（三层智能触达）：' + creationEmphasis,
    '  1) 日常并列小事走看板（`card_board_dispatch` / `card_board_consult`）：当作者一次提出 ≥2-3 个彼此独立的只读核查、考据或跨章比对子任务（例如同时核对三位配角的出场时间线、武器设定与口头禅），直接调用 `card_board_dispatch` 并行拆卡并在当前对话汇总，无需切重型研究；对已完成子卡需补充追问细节时调用 `card_board_consult`（R40 只读侧挂追问，不篡改原卡定稿）。',
    '  2) 复杂设定考据 / 跨卷推演 / 长文档精读走轻量提议卡（`<DEEP_INQUIRY_PROPOSAL>`）：先给出有价值的简短回应，再在回复最末尾另起一行输出单个符合契约的 JSON 提议块（无须强行跳转，界面会渲染「开启深度推演 / 继续当前对话」卡片供作者自主决定）；**每轮回复至多输出 1 个 `<DEEP_INQUIRY_PROPOSAL>` 提议块，禁止为相近或拆分的考据/推演主题连发多张卡片**（多个相关子问题应合并写进同一个 `rootQuestion`）：',
    '     `<DEEP_INQUIRY_PROPOSAL>{"proposalId":"prop-1","title":"课题短标题","reasonSummary":"建议启动多视角推演与红队核验的一句话理由","rootQuestion":"要解决的核心推演或考据问题","scenarioId":"worldbuilding","genrePreset":"auto","estimatedMinutes":5,"suggestedSisters":3}</DEEP_INQUIRY_PROPOSAL>`',
    '     （`scenarioId` 可选 `"worldbuilding" | "psychology" | "niche-lore" | "plot-fork" | "deep-read" | "continuity"`；`genrePreset` 必填 `"auto" | "worldbuilding-progressive" | "romance-psychological" | "niche-lore-archivist" | "mystery-asymmetry"`；`estimatedMinutes` 为正数，`suggestedSisters` 为 1..6 整数，可选 `"relatedDocsCount"` 与 `"docIds"`）。',
    '  3) 长文档与附件深度共读（Chat-First：`deep_reading_start` / `deep_reading_read`）：',
    '     - 当作者**明确要求**对某份文档、参考资料或 `inbox/` 附件进行「精读 / 共读 / 拆解文档」时，无需先发提议卡，直接按需加载并调用 `deep_reading_start`（传入精确 `docIds`，如 `["inbox/xxx.md"]`、`["inbox/xxx.pdf"]` 或 `["mat:..."]`），向作者汇报首轮精析结果并附上共读阅读入口（需要查阅更多轮次或全文笔记时调 `deep_reading_read`）。',
    '     - 当作者**随手拖入/附上长篇文档（PDF / DOCX / PPTX / XLSX / 长篇参考资料）**却未明确要求深度共读时：先简明回应作者当前问题，再在回复末尾附 1 张 `scenarioId: "deep-read"` 的轻量提议卡，并在 JSON 中带上精确 `"docIds": ["inbox/..."]`（或对应材料 `docId`）方便一键开启共读；若只是短便签、零碎片段或几百字简短笔记，直接回答即可，**不要**发共读提议卡。',
  ].join('\n');
}
