import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type {
  DeepReadingSessionSummary,
  DeepReadingTurnView,
  ReadingActionKind,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { buildInquiryTrackFrontmatter } from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';
import { buildWorldSandboxActorSisterTemplate } from '@closure/creative-domains/runtime/deepInquiry/genreSisterTemplates';
import type {
  SandboxActorProfile,
  SandboxActorTurnRecord,
  SandboxDelayedRipple,
  SandboxPublicDisclosure,
} from './inquiryGraphV20';

export const ACTION_DIRECTIVES: Record<
  ReadingActionKind,
  { label: string; systemInstruction: string }
> = {
  overview: {
    label: '全书骨架鸟瞰（Overview）',
    systemInstruction:
      '梳理全篇/全书的篇章脉络、核心论点或叙事主轴、关键概念版图，标出最值得精读的关键页码锚点。',
  },
  reconstruct: {
    label: '论证与叙事结构还原（Reconstruct）',
    systemInstruction:
      '拆解选定页段的论证链条或场景起承转合：核心主张/冲突、支撑论据/细节铺垫、转折机制与结构精妙处。',
  },
  presuppose: {
    label: '隐含前提与盲区深挖（Presuppose）',
    systemInstruction:
      '挖掘文本背后未明言的假设、时代语境限定、叙述者偏见或逻辑留白，指出可转化为小说冲突的缝隙。',
  },
  transform: {
    label: '创作转化与设定迁移（Transform）',
    systemInstruction:
      '将原文中的机制、历史细节或人物关系抽象为可迁移进当前小说创作的规则设定、桥段原型与意象工具。',
  },
  compare: {
    label: '双文本/跨章对读（Compare）',
    systemInstruction:
      '对照两份材料或前后章节在立场、修辞、细节口径上的异同与张力，标出互补点与分歧点。',
  },
  translate: {
    label: '术语破译与白话转译（Translate）',
    systemInstruction:
      '将艰深学术/古籍/外文/专业行话段落精准破译为清晰自然的中文创作语言，同时保留核心器物与专名质感。',
  },
  reread: {
    label: '慢镜头逐句重读（Reread）',
    systemInstruction: '聚焦关键页段做显微镜式重读：捕捉潜台词、感官动词、节奏留白与伏笔照应。',
  },
  generate: {
    label: '灵感卡片与叙事钩子生成（Generate）',
    systemInstruction:
      '基于共读积累提炼 3–5 张可直接用于世界观/人物/章节细纲的高密度灵感卡片与悬念追问。',
  },
};

export function writeReadingArtifact(
  projectRoot: string,
  artifactDirRelPath: string,
  relFile: string,
  markdown: string,
): void {
  const fullRel = `${artifactDirRelPath.replace(/\\/g, '/')}/${relFile.replace(/\\/g, '/')}`;
  const fullAbs = path.join(projectRoot, fullRel);
  assertWithinProject(projectRoot, fullAbs);
  mkdirSync(path.dirname(fullAbs), { recursive: true });
  atomicWriteFileSync(fullAbs, markdown, 'utf8');
}

export function projectHighlightsMarkdown(
  projectRoot: string,
  session: DeepReadingSessionSummary,
  turns: readonly DeepReadingTurnView[],
): void {
  const fm = buildInquiryTrackFrontmatter({
    effectiveRatingTrack: session.ratingTrack,
    targetChapterId: session.targetChapterId,
  });
  const lines = [
    `# 深度共读笔记总览：${session.title}`,
    '',
    `- **Session ID**：\`${session.sessionId}\``,
    `- **共读材料**：${session.docIds.map((d) => `\`${d}\``).join(', ')}`,
    `- **累计共读轮次**：${turns.length}`,
    '',
    ...turns.map((t, idx) => {
      const meta = ACTION_DIRECTIVES[t.actionKind];
      return [
        `## Turn ${idx + 1} · ${meta.label}${t.pageRangeLabel ? `（${t.pageRangeLabel}）` : ''}`,
        t.notesMarkdown,
        ...(t.promotedRunId ? [`\n> 🚀 已一键转入深度推演：\`${t.promotedRunId}\``] : []),
        '',
      ].join('\n');
    }),
  ];
  writeReadingArtifact(
    projectRoot,
    session.artifactDirRelPath,
    'HIGHLIGHTS.md',
    `${fm}${lines.join('\n')}`,
  );
}

export function buildBranchWriterUserPrompt(
  input: {
    readonly runId: string;
    readonly goal: string;
    readonly userInstructions?: readonly string[];
    readonly canonicalRulingsMarkdown?: string;
    readonly synthesizedFindingsMarkdown: string;
  },
  trimBySections: (markdown: string, maxChars: number) => string,
): string {
  const parts = [`## 深度推演目标（runId: \`${input.runId}\`）\n\n${input.goal.trim()}`];
  if (input.userInstructions?.length)
    parts.push(
      `## 作者硬性约束与指令\n\n${input.userInstructions.map((i) => `- ${i}`).join('\n')}`,
    );
  if (input.canonicalRulingsMarkdown?.trim())
    parts.push(
      `## 已拍板的权威裁决 (Canonical Rulings)\n\n${input.canonicalRulingsMarkdown.trim()}`,
    );
  const body = input.synthesizedFindingsMarkdown.trim()
    ? trimBySections(input.synthesizedFindingsMarkdown.trim(), 110_000)
    : '（无额外推演正文，请依据目标与作品基线推进）';
  parts.push(
    `## 多视角 DAG 推演综合定稿与待落地发现\n\n${body}`,
    '请现在开始通过工具在影子分支中完成真实、精确、结构化的编辑落地；如无需改动文件，说明原因后直接结束。',
  );
  return parts.join('\n\n');
}

export interface SandboxActorIsolatedPromptInput {
  readonly actor: SandboxActorProfile;
  readonly otherActorsPublicRoster: ReadonlyArray<{
    readonly actorId: string;
    readonly actorName: string;
    readonly tier: 'S' | 'A';
    readonly publicStance: string;
  }>;
  readonly round: number;
  readonly totalRounds: number;
  readonly rootQuestion: string;
  readonly whatIfPremise?: string;
  readonly asOfEpisodeId?: string;
  readonly actorWorldContextMarkdown: string;
  readonly actorAtlasLines: readonly string[];
  readonly actorCustomTableConstraints: readonly string[];
  readonly factionClockSummaries: readonly string[];
  readonly ownPriorTurns: readonly SandboxActorTurnRecord[];
  readonly admittedPublicFacts: readonly SandboxPublicDisclosure[];
  readonly arrivedDelayedIntel: readonly SandboxDelayedRipple[];
}

export function buildSandboxActorIsolatedPrompt(input: SandboxActorIsolatedPromptInput): {
  readonly systemPrompt: string;
  readonly userPrompt: string;
} {
  const tpl = buildWorldSandboxActorSisterTemplate({
    actorId: input.actor.actorId,
    actorName: input.actor.actorName,
    tier: input.actor.tier,
    round: input.round,
    totalRounds: input.totalRounds,
    publicStance: input.actor.publicStance,
    privateScheme: input.actor.privateScheme,
  });

  const systemPrompt = [
    tpl.systemDirective,
    '请严格输出一个 ```json 代码块，结构为：{"privateMonologue":"仅自己知道的内心算计（绝不向他方公开）","publicAction":"台面上可被他方观察到的公开动作","covertMove":"本回合暗中执行的幕后走子","targetActorId":"可选目标棋手ID","targetNodeId":"可选Atlas节点ID","resourceClaim":"可选资源消耗/争夺声明","slipCue":"可选可能暴露的马脚线索","summary":"一句话行动摘要"}。',
  ].join('\n');

  const eligiblePublicFacts = input.admittedPublicFacts.filter((f) => f.round < input.round);
  const eligibleArrivedIntel = input.arrivedDelayedIntel.filter(
    (r) =>
      r.arrivalRound <= input.round &&
      (r.targetActorIds.length === 0 || r.targetActorIds.includes(input.actor.actorId)),
  );
  const ownHistory = input.ownPriorTurns.filter(
    (t) => t.actorId === input.actor.actorId && t.round < input.round,
  );

  const userPrompt = [
    `## 沙盘总议题（第 ${input.round}/${input.totalRounds} 回合）`,
    input.rootQuestion,
    ...(input.asOfEpisodeId ? [`- **时间锚点**：\`${input.asOfEpisodeId}\``] : []),
    ...(input.whatIfPremise ? [`- **What-If 局势前提**：${input.whatIfPremise}`] : []),
    '## 你的角色档案与私密手牌（仅你可见）',
    `- **身份**：${input.actor.actorName}（\`${input.actor.actorId}\`，${input.actor.tier} 级棋手）`,
    `- **你的明面立场**：${input.actor.publicStance}`,
    `- **你的私下真实算计**：${input.actor.privateScheme}`,
    ...(input.actor.localSuperiority.length > 0
      ? [`- **你的局部优势筹码（防降智）**：${input.actor.localSuperiority.join('；')}`]
      : []),
    ...(input.actor.resourceCeiling ? [`- **你的资源上限**：${input.actor.resourceCeiling}`] : []),
    ...(input.actor.flipPrerequisites
      ? [`- **你的立场底线与倒戈前提**：${input.actor.flipPrerequisites}`]
      : []),
    ...(input.actor.ownSecrets ? [`- **你的独有隐情**：${input.actor.ownSecrets}`] : []),
    '## 同局其他棋手（仅含公开明面立场，绝无他方内心独白）',
    ...(input.otherActorsPublicRoster.length > 0
      ? input.otherActorsPublicRoster.map(
          (other) =>
            `- **${other.actorName}**（\`${other.actorId}\`，${other.tier}级）｜明面立场：${other.publicStance}`,
        )
      : ['- （当前无其他公开同局棋手）']),
    ...(input.actorWorldContextMarkdown.trim()
      ? [`## 你的认知边界内世界观与剧情事实\n${input.actorWorldContextMarkdown.trim()}`]
      : []),
    ...(input.actorAtlasLines.length > 0
      ? [`## 你可见的 Atlas 地形路网与通行约束\n${input.actorAtlasLines.join('\n')}`]
      : []),
    ...(input.actorCustomTableConstraints.length > 0
      ? [
          `## 自定义系统表硬约束（仅含公开与你名下指标）\n${input.actorCustomTableConstraints.join('\n')}`,
        ]
      : []),
    ...(input.factionClockSummaries.length > 0
      ? [`## 当前公开势力与宏观倒计时\n${input.factionClockSummaries.join('\n')}`]
      : []),
    ...(ownHistory.length > 0
      ? [
          '## 你前序回合的自身走子记忆（仅你可见）',
          ...ownHistory.map(
            (t) =>
              `- 第 ${t.round} 回合｜内心算计：${t.privateMonologue}｜公开动作：${t.publicAction}｜暗手：${t.covertMove}`,
          ),
        ]
      : []),
    ...(eligiblePublicFacts.length > 0
      ? [
          '## 前序回合裁判裁定已公开的事实',
          ...eligiblePublicFacts.map((f) => `- [第 ${f.round} 回合公开] ${f.summary}`),
        ]
      : []),
    ...(eligibleArrivedIntel.length > 0
      ? [
          '## 经 Atlas 路网延迟抵达你的最新情报',
          ...eligibleArrivedIntel.map(
            (r) =>
              `- [第 ${r.originRound} 回合发出 → 第 ${r.arrivalRound} 回合抵达｜${r.channelKind}] ${r.summary}`,
          ),
        ]
      : []),
  ].join('\n\n');

  return { systemPrompt, userPrompt };
}
