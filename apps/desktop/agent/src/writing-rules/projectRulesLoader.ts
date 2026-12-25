import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  antiClicheWordbankOverrideSchema,
  chapterRuleOverridesSchema,
  createDefaultChapterDistributionPolicy,
  isStyleExemplarLibraryActive,
  isWritingStyleEstablished,
  mergeAntiClicheWordbanks,
  resolveChapterIdForEpisode,
  resolveEffectiveRatingTrack,
  writingRulesConfigSchema,
  type AntiClicheWordbankOverride,
  type AntiClicheWordbankOverrideInput,
  type ChapterDistributionPolicy,
  type ChapterRuleOverrides,
  type ResearchBrief,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import { readProjectDocumentAssembledSync } from '../tool/readShardedProjectYaml';
import {
  compileCameraDiscipline,
  type CompiledCameraDisciplineResult,
} from './cameraDisciplineCompiler';
import { compileFiveStageStyleSlot } from './styleSuites';
import { compileChapterTitleDirective } from './titlePolicyCompiler';
import {
  compileAdultIntimacyEngine,
  compilePlatformCompliantWelfare,
  type CompiledAdultIntimacyResult,
} from './welfareAndIntimacyCompiler';
import {
  filterStyleExemplarLibraryForRatingTrack,
  loadProjectStyleExemplarLibrarySync,
} from './styleExemplarCompiler';
import { normalizeMutedClosureSlotsInput } from '../runtime/tavernSovereignty';
export * from './conditionalFeedbackCompiler';

export const WRITING_RULES_RELATIVE_PATH = 'settings/writing-rules.json';
export const CHAPTER_RULE_OVERRIDES_RELATIVE_PATH = 'settings/chapter-rule-overrides.json';
export const ANTI_CLICHE_WORDBANK_RELATIVE_PATH = 'settings/anti-cliche-wordbank.json';
export const STYLE_MARKDOWN_RELATIVE_PATH = 'settings/style.md';
export const WRITING_RULES_ARTIFACT_KEY = 'writing_rules';
export const CHAPTER_RULE_OVERRIDES_ARTIFACT_KEY = 'chapter_rule_overrides';
export const ANTI_CLICHE_WORDBANK_ARTIFACT_KEY = 'anti_cliche_wordbank_override';

/**
 * 同步读取 `<projectPath>/settings/style.md` 正文（剥除可选 YAML frontmatter）。
 * 不存在或为空时返回空串 `''`。
 */
export function readProjectStyleMarkdownSync(projectPath?: string | null, maxChars = 1500): string {
  if (!projectPath || !projectPath.trim()) return '';
  const stylePath = resolve(projectPath, STYLE_MARKDOWN_RELATIVE_PATH);
  if (!existsSync(stylePath)) return '';
  try {
    const raw = readFileSync(stylePath, 'utf-8');
    const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
    if (!stripped) return '';
    return stripped.length > maxChars ? `${stripped.slice(0, maxChars)}…` : stripped;
  } catch {
    return '';
  }
}

/**
 * 成人向高张力手艺精要摘要（仅在 `adult_native_r18` 或单章 `internal_unlocked` 时挂载）。
 * 全程保持性别与性向中立，显式兼容双女主纯百合（Yuri）与多元人物关系，严禁诱导无关异性角色或错误代词。
 */
export function compileAdultCraftPlaybookGuidance(options?: {
  genreTags?: readonly string[];
}): string {
  const tagsText = (options?.genreTags ?? []).join(' ');
  const hasSpecialSetting = /(?:ABO|信息素|魅魔|双修|向哨|异种|血族|人鱼)/iu.test(tagsText);
  const lines = [
    '【成人向高张力叙事手艺精要（性别中立·纯百合与多元设定友好）】',
    '- 体面剥落美学：最高张力源于克制假面一寸寸松动的过程，以 60% 视线交锋、呼吸试探、心理防线退让配比 40% 实质肢体递进，拒绝机械动作流水账与粗鄙套词。',
    '- 五感肌理锚点：善用触觉温差、衣料阻尼、指节抓握、发丝纠缠与耳畔压抑的轻喘放大临场感，让亲密互动真正推动人物信任度或位阶博弈。',
    '- 人物骨相与代词铁律：严格贴合本项目既定人物性别、性向与日常声口（如双女主纯百合作品全程保持女性塑造与「她」的视角代词，严禁混入异性套路角色或错误代词「他」）。',
  ];
  if (hasSpecialSetting) {
    lines.push(
      '- 特殊设定双通道共振：若涉及信息素（含女A女O）、灵识双修或精神图景，将现实肌肤触碰与第二感官通道（后颈腺体、识海潮汐、精神丝线）双线交织，越在情热巅峰越保留角色独有的骄傲与清醒偏爱。',
    );
  }
  return lines.join('\n');
}

export interface ExtractChapterRuleOverridesOptions {
  projectPath?: string | null;
  chapterId?: string | null;
  episodeId?: string | null;
}

function tryParseWritingRulesPayload(raw: unknown): WritingRulesConfig | null {
  if (!raw) return null;
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const parsed = writingRulesConfigSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

/**
 * 同步读取 `<projectPath>/settings/chapter-rule-overrides.json` 全量按章覆盖表（key = chapterId 或 episodeId）。
 * 文件不存在或结构损坏时返回空对象 `{}`。
 */
export function loadChapterRuleOverridesMapSync(
  projectPath?: string | null,
): Record<string, ChapterRuleOverrides> {
  if (!projectPath || !projectPath.trim()) return {};
  const filePath = resolve(projectPath, CHAPTER_RULE_OVERRIDES_RELATIVE_PATH);
  if (!existsSync(filePath)) return {};
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, ChapterRuleOverrides> = {};
    for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      const parsed = chapterRuleOverridesSchema.safeParse(val);
      if (parsed.success) {
        out[key] = parsed.data;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function resolveCandidateLookupKeys(
  artifacts?: Readonly<Record<string, unknown>>,
  options?: ExtractChapterRuleOverridesOptions,
): string[] {
  const keys: string[] = [];
  const pushKey = (k: unknown) => {
    if (typeof k === 'string') {
      const trimmed = k.trim();
      if (trimmed.length > 0 && !keys.includes(trimmed)) {
        keys.push(trimmed);
      }
    }
  };

  pushKey(options?.chapterId);

  if (artifacts) {
    const targetObj = artifacts['native_enhanced_chapter_target'];
    if (targetObj && typeof targetObj === 'object') {
      pushKey((targetObj as Record<string, unknown>).chapterId);
    }
    const creationPlan = artifacts['chapter_creation_plan'];
    if (creationPlan && typeof creationPlan === 'object') {
      pushKey((creationPlan as Record<string, unknown>).stem);
    }
    const briefInput = artifacts['chapter_brief_input'];
    if (briefInput && typeof briefInput === 'object') {
      pushKey((briefInput as Record<string, unknown>).chapterId);
    }
    const brief = artifacts['chapter_brief'];
    if (brief && typeof brief === 'object') {
      pushKey((brief as Record<string, unknown>).chapterId);
    }
  }

  const resolvedEpisodeId =
    (typeof options?.episodeId === 'string' && options.episodeId.trim()
      ? options.episodeId.trim()
      : undefined) ??
    (artifacts?.['chapter_brief_input'] && typeof artifacts['chapter_brief_input'] === 'object'
      ? ((artifacts['chapter_brief_input'] as Record<string, unknown>).episodeId as
          | string
          | undefined)
      : undefined);

  if (resolvedEpisodeId) {
    // Try resolving episodeId -> chapterId from basis project or project.yaml
    let episodes: Array<{ id: string; index: number }> | undefined;
    let novelChapters: Array<{ id: string; sort_order?: number }> | undefined;

    const basisRaw = artifacts?.['native_chapter_source_basis'];
    const basisProj =
      basisRaw && typeof basisRaw === 'object'
        ? ((basisRaw as Record<string, unknown>).project as Record<string, unknown> | undefined)
        : undefined;
    if (basisProj) {
      if (Array.isArray(basisProj.episode_outlines))
        episodes = basisProj.episode_outlines as Array<{ id: string; index: number }>;
      const novelRec = basisProj.novel as Record<string, unknown> | undefined;
      if (novelRec && Array.isArray(novelRec.chapters))
        novelChapters = novelRec.chapters as Array<{ id: string; sort_order?: number }>;
    } else if (options?.projectPath?.trim()) {
      const yamlPath = resolve(options.projectPath, 'project.yaml');
      if (existsSync(yamlPath)) {
        try {
          const doc = readProjectDocumentAssembledSync(options.projectPath);
          if (doc && typeof doc === 'object') {
            if (Array.isArray(doc.episode_outlines))
              episodes = doc.episode_outlines as Array<{ id: string; index: number }>;
            const novelRec = doc.novel as Record<string, unknown> | undefined;
            if (novelRec && Array.isArray(novelRec.chapters))
              novelChapters = novelRec.chapters as Array<{ id: string; sort_order?: number }>;
          }
        } catch {
          // ignore unreadable yaml
        }
      }
    }

    if (episodes || novelChapters) {
      const mappedChapterId = resolveChapterIdForEpisode(
        episodes,
        novelChapters,
        resolvedEpisodeId,
        undefined,
      );
      pushKey(mappedChapterId);

      // Dual-track interlude resilience & explicit sort_order === episode.index fallback:
      // 1) When 12.5 `interlude_bonus` / `side_story` rows exist in `novel.chapters`, map against mainline chapters' 0-based order;
      // 2) When a project stores `sort_order` matching `episode.index` (e.g. 1-based or sparse chapter numbers), match by `sort_order === episode.index`.
      if (!mappedChapterId && episodes && novelChapters) {
        const mainlineChapters = novelChapters.filter((ch) => {
          const rec = ch as Record<string, unknown>;
          const kind = rec.chapter_kind ?? rec.chapterKind;
          return kind !== 'interlude_bonus' && kind !== 'interlude' && kind !== 'side_story';
        });
        const mainlineMapped = resolveChapterIdForEpisode(
          episodes,
          mainlineChapters.map((c, idx) => ({ id: c.id, sort_order: idx })),
          resolvedEpisodeId,
          undefined,
        );
        pushKey(mainlineMapped);

        const targetEp = episodes.find((ep) => ep.id === resolvedEpisodeId);
        if (targetEp && typeof targetEp.index === 'number') {
          const directOrderMatch = novelChapters.find((ch) => ch.sort_order === targetEp.index);
          pushKey(directOrderMatch?.id);
        }
      }
    }
    pushKey(resolvedEpisodeId);
  }

  return keys;
}

export function extractChapterRuleOverrides(
  artifacts?: Readonly<Record<string, unknown>>,
  options?: ExtractChapterRuleOverridesOptions,
): ChapterRuleOverrides | undefined {
  const candidateKeys = resolveCandidateLookupKeys(artifacts, options);

  if (artifacts) {
    const direct = artifacts[CHAPTER_RULE_OVERRIDES_ARTIFACT_KEY];
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      const directRec = direct as Record<string, unknown>;
      // Check if `direct` is a per-chapter map `{ [chapterId]: overrides }` first when keys match
      for (const key of candidateKeys) {
        if (key in directRec && directRec[key] && typeof directRec[key] === 'object') {
          const byKey = chapterRuleOverridesSchema.safeParse(directRec[key]);
          if (byKey.success) return byKey.data;
        }
      }
      // Otherwise parse `direct` itself as a single ChapterRuleOverrides object (only when it carries known override keys)
      const knownOverrideKeys = Object.keys(chapterRuleOverridesSchema.shape);
      if (knownOverrideKeys.some((k) => k in directRec)) {
        const parsed = chapterRuleOverridesSchema.safeParse(direct);
        if (parsed.success) return parsed.data;
      }
    }
    const briefInput = artifacts['chapter_brief_input'];
    if (briefInput && typeof briefInput === 'object') {
      const nested = (briefInput as Record<string, unknown>).chapterRuleOverrides;
      if (nested && typeof nested === 'object') {
        const parsed = chapterRuleOverridesSchema.safeParse(nested);
        if (parsed.success) return parsed.data;
      }
    }
  }

  if (options?.projectPath && candidateKeys.length > 0) {
    const diskMap = loadChapterRuleOverridesMapSync(options.projectPath);
    for (const key of candidateKeys) {
      if (diskMap[key]) {
        return diskMap[key];
      }
    }
  }

  return undefined;
}

function tryParseAntiClicheOverridePayload(raw: unknown): AntiClicheWordbankOverride | null {
  if (!raw) return null;
  let candidate: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      candidate = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }
  const rec = candidate as Record<string, unknown>;
  const knownKeys = Object.keys(antiClicheWordbankOverrideSchema.shape);
  if (!knownKeys.some((key) => key in rec)) {
    return null;
  }
  const parsed = antiClicheWordbankOverrideSchema.safeParse(rec);
  return parsed.success ? parsed.data : null;
}

function extractEmbeddedAntiClicheOverride(
  rawWritingRules: unknown,
): AntiClicheWordbankOverride | null {
  if (!rawWritingRules) return null;
  let obj: unknown = rawWritingRules;
  if (typeof rawWritingRules === 'string') {
    try {
      obj = JSON.parse(rawWritingRules);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const direct =
    tryParseAntiClicheOverridePayload(rec.antiClicheWordbankOverride) ??
    tryParseAntiClicheOverridePayload(rec.antiClicheWordbank);
  if (direct) return direct;
  const cam = rec.cameraDiscipline;
  if (cam && typeof cam === 'object' && !Array.isArray(cam)) {
    const rhet = (cam as Record<string, unknown>).rhetoric;
    if (rhet && typeof rhet === 'object' && !Array.isArray(rhet)) {
      const rhetRec = rhet as Record<string, unknown>;
      return (
        tryParseAntiClicheOverridePayload(rhetRec.antiClicheWordbankOverride) ??
        tryParseAntiClicheOverridePayload(rhetRec.antiClicheWordbank)
      );
    }
  }
  return null;
}

/**
 * 同步读取项目或预设包中的反 AI 套话词库加减覆写（`AntiClicheWordbankOverride`）：
 * 查找优先级：
 * 1. `artifacts['anti_cliche_wordbank_override']` / `artifacts['anti_cliche_wordbank']`
 * 2. `artifacts['writing_rules']` 内嵌的 `antiClicheWordbank(Override)` 字段
 * 3. `<projectPath>/settings/anti-cliche-wordbank.json`
 * 4. `<projectPath>/settings/writing-rules.json` 内嵌的 `antiClicheWordbank(Override)` 字段
 */
export function loadAntiClicheWordbankOverrideSync(
  projectPath?: string | null,
  artifacts?: Readonly<Record<string, unknown>>,
): AntiClicheWordbankOverride | null {
  if (artifacts) {
    for (const key of [ANTI_CLICHE_WORDBANK_ARTIFACT_KEY, 'anti_cliche_wordbank'] as const) {
      if (key in artifacts) {
        const parsed = tryParseAntiClicheOverridePayload(artifacts[key]);
        if (parsed) return parsed;
      }
    }
    if (WRITING_RULES_ARTIFACT_KEY in artifacts) {
      const embedded = extractEmbeddedAntiClicheOverride(artifacts[WRITING_RULES_ARTIFACT_KEY]);
      if (embedded) return embedded;
    }
  }
  if (!projectPath || !projectPath.trim()) {
    return null;
  }
  const dedicatedPath = resolve(projectPath, ANTI_CLICHE_WORDBANK_RELATIVE_PATH);
  if (existsSync(dedicatedPath)) {
    try {
      const parsed = tryParseAntiClicheOverridePayload(readFileSync(dedicatedPath, 'utf-8'));
      if (parsed) return parsed;
    } catch {
      // ignore malformed dedicated file
    }
  }
  const rulesPath = resolve(projectPath, WRITING_RULES_RELATIVE_PATH);
  if (existsSync(rulesPath)) {
    try {
      const embedded = extractEmbeddedAntiClicheOverride(readFileSync(rulesPath, 'utf-8'));
      if (embedded) return embedded;
    } catch {
      // ignore unreadable writing-rules.json
    }
  }
  return null;
}

export function loadProjectWritingRulesSync(
  projectPath?: string | null,
  artifacts?: Readonly<Record<string, unknown>>,
): WritingRulesConfig | null {
  if (artifacts && WRITING_RULES_ARTIFACT_KEY in artifacts) {
    const fromArtifact = tryParseWritingRulesPayload(artifacts[WRITING_RULES_ARTIFACT_KEY]);
    if (fromArtifact) return fromArtifact;
  }
  if (!projectPath || !projectPath.trim()) return null;
  const filePath = resolve(projectPath, WRITING_RULES_RELATIVE_PATH);
  if (!existsSync(filePath)) return null;
  try {
    return tryParseWritingRulesPayload(readFileSync(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

export async function loadProjectWritingRules(
  projectPath?: string | null,
  artifacts?: Readonly<Record<string, unknown>>,
): Promise<WritingRulesConfig | null> {
  if (artifacts && WRITING_RULES_ARTIFACT_KEY in artifacts) {
    const fromArtifact = tryParseWritingRulesPayload(artifacts[WRITING_RULES_ARTIFACT_KEY]);
    if (fromArtifact) return fromArtifact;
  }
  if (!projectPath || !projectPath.trim()) return null;
  const filePath = resolve(projectPath, WRITING_RULES_RELATIVE_PATH);
  try {
    return tryParseWritingRulesPayload(await readFile(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

export interface CompilePlannerRulesOptions {
  target: 'story-planner' | 'episode-planner';
  /** 当前规划分卷 ID（对齐 outline.phases[].id） */
  phaseId?: string | null;
  phaseTitle?: string | null;
  /** 若未锁定单卷，可传入总纲全部 phases 以便按卷列出差异化章名规律 */
  outlinePhases?: readonly { id: string; title?: string }[];
  recentTitles?: readonly string[];
  genreTags?: readonly string[];
  /** 可选目标章序（0-based）：<= 2 时自动为 episode-planner 挂载第①开局槽 */
  chapterOrdinal?: number;
  /** 显式要求在 episode-planner 中一并挂载第①开局槽（如首三章专项重排） */
  includeOpeningSlot?: boolean;
}

export const OPENING_ENDING_FOUR_GRID_DIRECTIVE = [
  '【首尾四格镜像锚点（opening_anchor ↔ ending_anchor 呼应纪律）】',
  '- 产出或更新整书总纲（outline_update）时，请同步生成首尾四格镜像对照对象：',
  '  - `opening_anchor`（左栏开篇四格：`premise_snapshot` 处境概要、`inciting_conflict` 起始困局、`protagonist_start_state` 主角初始状态、`opening_hook` 黄金三章钩子）；',
  '  - `ending_anchor`（右栏结局四格：`finale_snapshot` 终局图景、`resolution_method` 破局方式、`protagonist_end_state` 主角最终蜕变、`emotional_aftertaste` 收尾情感余味）。',
  '- 确保开篇困局与终局破局、初始状态与最终蜕变形成清晰的前后镜像呼应，各分卷 `phases[].id` 与集纲 `phase_ref` 保持稳定对齐。',
].join('\n');

export const STORY_UNITS_PLANNER_GUIDE = [
  '【中观剧情单元（story_units：3–10 集六步法微弧）】',
  '- 在分卷（`phases[]`）与单章（`episode_outlines[]`）之间，优先用 `phases[].story_units`（无分卷骨架模式可挂顶层 `outline.story_units`）按 3–10 集切分独立中观剧情单元，避免百章长卷中途塌腰或流水账平推：',
  '  1. 单元六步微弧（`six_steps` 唯一规范键，严禁写 `opening_situation` / `goal_anchor` / `six_step_arc` 等废弃旧键）：`incident`（情绪事件/起）→ `desire`（单元欲望目标/起）→ `obstacle`（困境阻碍/承）→ `solution`（破局方法途径/承）→ `climax_twist`（行动解决与高潮转折/转）→ `harvest_hook`（四维收获结算与持续线转续钩子/合），并按需标注 `estimated_episodes`、`line_role` 与 `functional_cast`。',
  '  2. 九大情节模式（`PLOT_MODE_VOCAB` / `plot_mode`）按需轮换组合：`冲突对抗`、`竞争排名`、`情感关系`、`身份职业`、`建设养成`、`冒险奇遇`、`生存副本`、`悬疑解谜`、`博弈谋略`，相邻单元主动错开同质套路。',
].join('\n');

export const GOLDEN_THREE_CHAPTERS_EPISODE_GUIDE = [
  '【黄金三章分集节拍（第 1–3 章开局专项纪律）】',
  '- 涉及全书第 1–3 章（index 0..2）集纲编排时，必须落实「开局四格兑现 + 三章三级跳」：',
  '  - 第 1 章（切入与立人）：前 500 字直接切入异常事件或生存困局（`inciting_conflict`），用一次具体行动立住主角核心特质（`protagonist_start_state`），严禁大段抛世界观编年史或等级说明书；章末抛出首个即时悬念。',
  '  - 第 2 章（破局微爽与升级）：亮出主角独特筹码/金手指/专业手腕完成首次小反击，随即引出更高压的利益冲突或强敌锁定。',
  '  - 第 3 章（开局小高潮与长线锚定）：完成首轮干脆利落的阶段结算，兑现 `opening_hook` 核心卖点，并顺势抛入驱动首卷主线的长程期待锚点。',
].join('\n');

export const EPISODE_PLANNER_CRAFT_GUIDE = [
  '【集纲叙事工程核心纪律（反转·兑现·期待感·角色分工·面板节制）】',
  '- 单元归属与冲突链标注：每集明确所属 `unit_ref`（关联 `story_units[].id`，严禁写废弃键 `story_unit_id`）与单元四相位 `unit_phase`（严格使用规范枚举 `setup` 起 / `escalate` 承 / `climax` 转 / `harvest` 合，严禁写 `escalation`/`twist`/`aftermath`），并在 `conflict_chain` 中交代 `inciting_cause`、`trigger_fuse`、`obstacle_escalation`、`solution_means`、`twist_type`、`payoff_settlement`，做到集集有位移、三至十集一闭环。',
  '- 三族九类转折机制（`TWIST_MECHANISM_VOCAB` / `conflict_chain.twist_type`）：高潮与拐点优先明确反转抓手——阻碍递进类（`阻碍递进·阻碍转折` / `阻碍递进·方法转折` / `阻碍递进·误导转折`）、目标颠覆类（`目标颠覆·偏差转折`［揭开更大隐秘或陷入取舍利益两难］ / `目标颠覆·反差转折` / `目标颠覆·规则转折`）、人物反差类（`人物反差·目的转折` / `人物反差·人物转折` / `人物反差·动态转折`）。',
  '- 结局反馈四重奏（`PAYOFF_SETTLEMENT_VOCAB` / `conflict_chain.payoff_settlement`）：关键收割章避免单薄赢球，优先叠满 `直接收益`（战利品/突破/晋升硬核落袋）、`精神反馈`（正面回击质疑与执念得偿）、`人物反应`（敌方破防/友方安心/旁观失态/高位侧目分层烘托）、`伏笔延续`（收获中浮现新隐秘牵引下一单元）。',
  '- 十一类期待感锚点与周期续草：围绕目标悬念、危机倒计时（`countdown_crisis`）、秘密揭晓、底牌首秀（`power_showcase`）、恩怨清算（`revenge_debt`）、重逢掉马、境界晋升、开箱分赃、榜单赛程（`ranking_milestone`）、信息差待破、预言应验（`prophecy`）交替布局；长线承诺须设 `cadenceChapters` 定期续草推进，严禁埋后十章零回响遗忘。',
  '- 八类功能人物各司其职（`FUNCTIONAL_CHARACTER_ROLE_VOCAB`）：按 `情绪人物` / `困境人物` / `方法人物` / `冲突人物` / `背景人物` / `伪装人物` / `任务人物` / `全局人物` 分配场内职责，拒绝功能重叠的工具人扎堆。',
  '- 系统面板非水字数铁律（Full vs Compact HUD）：仅在金手指首次觉醒解锁、大境界质变突破、或跨越完整剧情单元后的阶段盘点时允许展示完整面板（Full HUD）；日常加点、经验微涨与技能冷却递减一律采用 1–2 行增量提示（Compact HUD），严禁固定隔几章刷全量属性表水字数。',
].join('\n');

export const DEFAULT_GOLDEN_THREE_CHAPTERS_WRITER_BASELINE = [
  '【黄金三章正文执行基线（第 1–3 章默认硬约束）】',
  '- 开场禁说明书：严禁在章首连续铺陈世界观背景、境界体系或人物履历，必须在具体场景动作与感官异常中自然带出处境。',
  '- 卖点与反差快落：以具体器物细节、言行决断立住主角鲜明底色，压紧冲突密度，章末必须停在未决危机或认知颠覆钩子上。',
].join('\n');

/**
 * 编译面向大纲规划器（`story-planner` / `episode-planner`）的环节专属写作规则与章名策略块：
 * - `story-planner`：挂载第①开局槽 + 第②卷纲槽 + `opening_anchor` ↔ `ending_anchor` 四格呼应指引；
 * - `episode-planner`：挂载第②卷纲槽 + 第③章名槽 + 三级按卷章节标题规则（含 1 主标题 + 2 备选章名）；
 * - 绝不混入正文修辞或润色槽，保持规划上下文高信噪比。
 */
export function compilePlannerWritingRules(
  config: WritingRulesConfig | null | undefined,
  options: CompilePlannerRulesOptions,
): string {
  if (!config) return '';

  const allowAdult = config.bookDistributionProfile === 'adult_native_r18';
  const blocks: string[] = [];

  if (options.target === 'story-planner') {
    const slot1 = compileFiveStageStyleSlot(config.fiveStageStyle, 'opening', {
      allowAdult,
      isOutlinePlanning: true,
    });
    if (slot1) blocks.push(slot1);

    const slot2 = compileFiveStageStyleSlot(config.fiveStageStyle, 'arcTree', {
      allowAdult,
      isOutlinePlanning: true,
    });
    if (slot2) blocks.push(slot2);

    blocks.push(OPENING_ENDING_FOUR_GRID_DIRECTIVE);
    blocks.push(STORY_UNITS_PLANNER_GUIDE);
  } else {
    const wantsOpeningSlot =
      options.includeOpeningSlot === true ||
      (options.chapterOrdinal !== undefined &&
        options.chapterOrdinal >= 0 &&
        options.chapterOrdinal <= 2);
    if (wantsOpeningSlot) {
      const slot1 = compileFiveStageStyleSlot(config.fiveStageStyle, 'opening', {
        allowAdult,
        chapterOrdinal: options.chapterOrdinal ?? 0,
      });
      if (slot1) blocks.push(slot1);
    }

    const slot2 = compileFiveStageStyleSlot(config.fiveStageStyle, 'arcTree', {
      allowAdult,
    });
    if (slot2) blocks.push(slot2);

    const slot3 = compileFiveStageStyleSlot(config.fiveStageStyle, 'chapterTitle', {
      allowAdult,
    });
    if (slot3) blocks.push(slot3);

    blocks.push(GOLDEN_THREE_CHAPTERS_EPISODE_GUIDE);
    blocks.push(STORY_UNITS_PLANNER_GUIDE);
    blocks.push(EPISODE_PLANNER_CRAFT_GUIDE);

    const overrideKeys = Object.keys(config.chapterTitlePolicy.volumeOverrides);
    if (
      !options.phaseId &&
      options.outlinePhases &&
      options.outlinePhases.length > 0 &&
      overrideKeys.length > 0
    ) {
      const perPhaseBlocks = options.outlinePhases
        .map((ph) =>
          compileChapterTitleDirective(config.chapterTitlePolicy, {
            phaseId: ph.id,
            phaseTitle: ph.title,
            recentTitles: options.recentTitles,
            allowAdult,
            includeCandidatesInstruction: true,
          }),
        )
        .filter((b) => b.length > 0);
      if (perPhaseBlocks.length > 0) {
        blocks.push(perPhaseBlocks.join('\n\n'));
      }
    } else {
      const titleDirective = compileChapterTitleDirective(config.chapterTitlePolicy, {
        phaseId: options.phaseId,
        phaseTitle: options.phaseTitle,
        recentTitles: options.recentTitles,
        allowAdult,
        includeCandidatesInstruction: true,
      });
      if (titleDirective) blocks.push(titleDirective);
    }
  }

  return blocks.join('\n\n');
}

export interface CompileWriterChapterRulesOptions {
  chapterOrdinal?: number;
  phaseId?: string | null;
  phaseTitle?: string | null;
  recentTitles?: readonly string[];
  genreTags?: readonly string[];
  chapterOverrides?: ChapterRuleOverrides;
  manipulationModes?: readonly string[];
  chapterTaskSummaryText?: string;
  cameraDisciplineEnabled?: boolean;
  /** 当原文范段库启用抽象文风自动静音时，静音 opening/proseNarrative 抽象长篇论述，保留硬约束。 */
  muteAbstractStyleProse?: boolean;
  sovereignty?: { mutedSlots?: ReadonlySet<string> | readonly string[]; pureProse?: boolean };
}

export interface CompiledWriterChapterRules {
  distributionPolicy: ChapterDistributionPolicy;
  allowAdult: boolean;
  /** 注入 stablePrefix 的静态规则块（Phase 1 与 Phase 2 逐字节严格一致） */
  stablePrefixRulesBlock: string;
  /** 仅附加在 Phase 1 动笔前自查提示词末尾的核查项 */
  phase1SelfCheckBlock: string;
  /** 根据 Phase 1 调查简报动态生成 Phase 2 补充指令块，不触碰 stablePrefix */
  buildPhase2DynamicSupplement: (brief?: ResearchBrief) => string;
  cameraResult: CompiledCameraDisciplineResult;
  adultIntimacyResult: CompiledAdultIntimacyResult;
}

function clampOverridesForProfile(
  profile: WritingRulesConfig['bookDistributionProfile'],
  overrides?: ChapterRuleOverrides,
): ChapterRuleOverrides | undefined {
  return profile === 'public_serialized' && overrides?.distributionPolicy
    ? {
        ...overrides,
        distributionPolicy: {
          ...overrides.distributionPolicy,
          distributionMode: 'public_platform',
        },
      }
    : overrides;
}

function resolveEffectiveDistribution(
  config: WritingRulesConfig,
  chapterOverrides?: ChapterRuleOverrides,
): {
  overrides: ChapterRuleOverrides | undefined;
  distributionPolicy: ChapterDistributionPolicy;
  allowAdult: boolean;
} {
  const overrides = clampOverridesForProfile(config.bookDistributionProfile, chapterOverrides);
  const baseDist = createDefaultChapterDistributionPolicy(
    overrides?.distributionPolicy?.chapterKind ?? 'mainline',
    config.bookDistributionProfile,
  );
  const rawDist: ChapterDistributionPolicy = {
    ...baseDist,
    ...(overrides?.distributionPolicy ?? {}),
  };
  const distributionPolicy: ChapterDistributionPolicy =
    config.bookDistributionProfile === 'public_serialized'
      ? { ...rawDist, distributionMode: 'public_platform' }
      : rawDist;
  const allowAdult = resolveEffectiveRatingTrack({
    bookDistributionProfile: config.bookDistributionProfile,
    chapterDistributionMode: distributionPolicy.distributionMode,
  }).allowAdult;
  return { overrides, distributionPolicy, allowAdult };
}

/**
 * 编译单章写手节点（`writer-node.ts`）的双阶段规则包，单源处理静音槽与纯散文主权并守死 Phase 1/2 `stablePrefix` 字节相等。
 */
export function compileWriterChapterRules(
  config: WritingRulesConfig,
  options?: CompileWriterChapterRulesOptions,
): CompiledWriterChapterRules {
  const { overrides, distributionPolicy, allowAdult } = resolveEffectiveDistribution(
    config,
    options?.chapterOverrides,
  );
  const mutedSlots = normalizeMutedClosureSlotsInput(options?.sovereignty?.mutedSlots);
  const pureProse = options?.sovereignty?.pureProse === true;
  const muteProseOrder = mutedSlots.has('prose_order');
  const muteAbstractProse = muteProseOrder || options?.muteAbstractStyleProse === true;
  const muteIntimacy = mutedSlots.has('intimacy_subpack');
  const staticBlocks: string[] = [];
  if (!muteAbstractProse && options?.chapterOrdinal !== undefined) {
    const slot1 = compileFiveStageStyleSlot(config.fiveStageStyle, 'opening', {
      allowAdult,
      chapterOrdinal: options.chapterOrdinal,
    });
    if (slot1) staticBlocks.push(slot1);
    else if (options.chapterOrdinal >= 0 && options.chapterOrdinal <= 2)
      staticBlocks.push(DEFAULT_GOLDEN_THREE_CHAPTERS_WRITER_BASELINE);
  }
  const slot3 = compileFiveStageStyleSlot(config.fiveStageStyle, 'chapterTitle', { allowAdult });
  if (slot3) staticBlocks.push(slot3);
  const titleDirective = compileChapterTitleDirective(config.chapterTitlePolicy, {
    phaseId: options?.phaseId,
    phaseTitle: options?.phaseTitle,
    recentTitles: options?.recentTitles,
    allowAdult,
    chapterOverrides: overrides,
    includeCandidatesInstruction: !pureProse && config.chapterTitlePolicy.candidateCount >= 2,
  });
  if (titleDirective) staticBlocks.push(titleDirective);
  if (!muteAbstractProse) {
    const slot4 = compileFiveStageStyleSlot(config.fiveStageStyle, 'proseNarrative', {
      allowAdult,
    });
    if (slot4) staticBlocks.push(slot4);
  }

  const cameraResult = compileCameraDiscipline(config.cameraDiscipline, {
    enabled: options?.cameraDisciplineEnabled ?? true,
    bookDistributionProfile: config.bookDistributionProfile,
    distributionMode: distributionPolicy.distributionMode,
    chapterOverrides: overrides,
    manipulationModes: options?.manipulationModes,
    ...(mutedSlots.size > 0 ? { mutedSlots } : {}),
  });
  if (cameraResult.stableRulesBlock) staticBlocks.push(cameraResult.stableRulesBlock);

  const adultIntimacyResult = muteIntimacy
    ? {
        active: false,
        effectiveArousalGate: 'flexible_romance' as const,
        engineRulesBlock: '',
        phase1KinematicsBlock: '',
      }
    : compileAdultIntimacyEngine(config.adultIntimacy, {
        bookDistributionProfile: config.bookDistributionProfile,
        distributionPolicy,
        genreTags: options?.genreTags,
        chapterOverrides: overrides,
      });

  const effectiveSexCeiling =
    overrides?.ratingCeilingOverride?.sex ?? config.publicPlatformCeiling.sex;
  const preservePublicS0Baseline = !allowAdult && effectiveSexCeiling === 'S0';
  if (!muteIntimacy && adultIntimacyResult.active && adultIntimacyResult.engineRulesBlock) {
    staticBlocks.push(
      adultIntimacyResult.engineRulesBlock,
      compileAdultCraftPlaybookGuidance({ genreTags: options?.genreTags }),
    );
  } else if (!muteIntimacy || preservePublicS0Baseline) {
    const welfareBaseline = compilePlatformCompliantWelfare(config.platformCompliantWelfare, {
      bookDistributionProfile: config.bookDistributionProfile,
      publicPlatformCeiling: config.publicPlatformCeiling,
      distributionPolicy,
      chapterOverrides: overrides,
    });
    if (welfareBaseline.staticBaselineBlock) staticBlocks.push(welfareBaseline.staticBaselineBlock);
  }

  if (overrides?.customChapterNotes?.trim()) {
    staticBlocks.push(`【本章作者特别叮嘱】\n${overrides.customChapterNotes.trim()}`);
  }

  const phase1Blocks: string[] = [
    ...(cameraResult.phase1SelfCheckBlock ? [cameraResult.phase1SelfCheckBlock] : []),
    ...(!muteIntimacy && adultIntimacyResult.active && adultIntimacyResult.phase1KinematicsBlock
      ? [adultIntimacyResult.phase1KinematicsBlock]
      : []),
  ];

  const buildPhase2DynamicSupplement = (brief?: ResearchBrief): string => {
    const dynamicBlocks: string[] = [];
    if (!muteIntimacy && !adultIntimacyResult.active) {
      const briefText = brief
        ? [brief.plan, ...brief.execution_plan.map((ep) => `${ep.beat_coverage} ${ep.notes}`)].join(
            '\n',
          )
        : '';
      const combinedSignalText = [options?.chapterTaskSummaryText ?? '', briefText]
        .filter((s) => s.length > 0)
        .join('\n');
      const welfareDynamic = compilePlatformCompliantWelfare(config.platformCompliantWelfare, {
        bookDistributionProfile: config.bookDistributionProfile,
        publicPlatformCeiling: config.publicPlatformCeiling,
        distributionPolicy,
        chapterOverrides: overrides,
        sceneContextText: combinedSignalText,
      });
      if (welfareDynamic.dynamicPhase2Block) dynamicBlocks.push(welfareDynamic.dynamicPhase2Block);
    }
    if (
      !pureProse &&
      config.chapterTitlePolicy.enabled &&
      config.chapterTitlePolicy.candidateCount >= 2
    ) {
      const extraCount = config.chapterTitlePolicy.candidateCount - 1;
      dynamicBlocks.push(
        `【章名候选附加字段】在输出 JSON 对象中，除主标题 \`title\` 外，可一并附带 \`candidateTitles\` 字符串数组（含 ${extraCount} 个不同钩子角度的备选章名）。`,
      );
    }
    return dynamicBlocks.join('\n\n');
  };

  return {
    distributionPolicy,
    allowAdult,
    stablePrefixRulesBlock: staticBlocks.join('\n\n'),
    phase1SelfCheckBlock: phase1Blocks.join('\n\n'),
    buildPhase2DynamicSupplement,
    cameraResult,
    adultIntimacyResult,
  };
}

/**
 * 编译面向润色精修节点（`revision-optimizer-node.ts`）的第⑤润色槽与修辞去油锁指令。
 */
export function compileRevisionPolishRules(
  config: WritingRulesConfig | null | undefined,
  options?: { chapterOverrides?: ChapterRuleOverrides; muteAbstractStyleProse?: boolean },
): string {
  if (!config) return '';
  const { overrides, distributionPolicy, allowAdult } = resolveEffectiveDistribution(
    config,
    options?.chapterOverrides,
  );
  const distributionMode = distributionPolicy.distributionMode;
  const blocks: string[] = [];
  const slot5 =
    options?.muteAbstractStyleProse === true
      ? ''
      : compileFiveStageStyleSlot(config.fiveStageStyle, 'polishRevision', { allowAdult });
  if (slot5) blocks.push(slot5);

  const camera = compileCameraDiscipline(config.cameraDiscipline, {
    bookDistributionProfile: config.bookDistributionProfile,
    distributionMode,
    chapterOverrides: overrides,
    enabledDimensions: {
      D1: false,
      D2: false,
      D3: false,
      D4: false,
      D5: false,
      D6: true,
      D7: false,
      D8: false,
    },
  });

  if (config.cameraDiscipline.pov.hardLockForAutoRevise) {
    blocks.push(
      `【视角硬锁】精修期间严禁更改原稿人称与视点锚点模式（${config.cameraDiscipline.pov.mode}）。`,
    );
  }
  if (camera.activeForbiddenTerms.length > 0) {
    blocks.push(
      `【禁用套话不退化红线】精修改写时严禁新引入以下套话词：${camera.activeForbiddenTerms.slice(0, 24).join('、')}。`,
    );
  }
  return blocks.join('\n\n');
}

export interface CompileDialogueAndInquiryRulesOptions {
  chapterId?: string | null;
  episodeId?: string | null;
  artifacts?: Readonly<Record<string, unknown>>;
  maxStyleChars?: number;
}

const POV_MODE_SHORT_LABEL: Record<WritingRulesConfig['cameraDiscipline']['pov']['mode'], string> =
  {
    first_person_limited: '第一人称限知（「我」）',
    third_person_single: '单章单锚点第三人称限知',
    third_person_flexible_foil: '第三人称机动侧写（主锚点＋高光切旁观）',
    third_person_rotating: '分幕轮换第三人称限知',
    omniscient_observer: '全知调度视点',
    second_person_immersive: '第二人称沉浸（「你」）',
  };

const ENDING_SHORT_LABEL: Record<
  WritingRulesConfig['cameraDiscipline']['pacing']['endingDiscipline'],
  string
> = {
  concrete_image_freeze: '具象画面定格收尾（严禁章末旁白总结升华或下集预告）',
  cliffhanger_cut: '悬念陡断收尾（关键抉择前半秒切黑，不补解释句）',
  natural_cadence: '余韵自然收束（随场景声光自然落句）',
};

/**
 * 编译面向主对话（Leader / 方法论 / `workbench_write_draft`）与深度追问（`DeepInquiry`）的
 * 结构化精简写作规则与双轨尺度摘要。
 * 当项目未配置 `writing-rules.json`、`chapter-rule-overrides.json` 且无 `style.md` 时严格返回空串 `''`。
 */
export function compileDialogueAndInquiryRulesSummary(
  projectPath?: string | null,
  options?: CompileDialogueAndInquiryRulesOptions,
): string {
  const config = loadProjectWritingRulesSync(projectPath, options?.artifacts);
  const overridesMap = loadChapterRuleOverridesMapSync(projectPath);
  const targetOverride = extractChapterRuleOverrides(options?.artifacts, {
    projectPath,
    chapterId: options?.chapterId,
    episodeId: options?.episodeId,
  });
  const styleBody = readProjectStyleMarkdownSync(projectPath, options?.maxStyleChars ?? 1200);

  if (!config && !targetOverride && Object.keys(overridesMap).length === 0 && !styleBody) {
    return '';
  }

  const sections: string[] = ['【项目文风与尺度创作规则（硬约束摘要）】'];

  if (config) {
    const profile = config.bookDistributionProfile;
    const effectiveTargetOverride = clampOverridesForProfile(profile, targetOverride);
    const targetDistMode = effectiveTargetOverride?.distributionPolicy?.distributionMode;
    const allowAdult = resolveEffectiveRatingTrack({
      bookDistributionProfile: profile,
      chapterDistributionMode: targetDistMode,
    }).allowAdult;

    if (profile === 'adult_native_r18') {
      sections.push(
        '- 整书发行与尺度轨道：原生 R18 深度创作（adult_native_r18，开放 S4 全感官深度描写，关闭公开平台敏感词预检；严守作品既定角色性别、性向与声口一致性）。',
      );
    } else
      sections.push(
        profile === 'dual_track_hybrid'
          ? `- 整书发行与尺度轨道：双轨并行模式（dual_track_hybrid；公开主线章上限 ${config.publicPlatformCeiling.sex}/${config.publicPlatformCeiling.violence}，独立番外/12.5 internal_unlocked 章解限深度创作；严守双轨记忆硬隔离——公开主线规划与草稿绝不直接引用或剧透未脱敏解限番外的私密细节，仅使用 sanitizedBridgeFacts 公开桥接事实）。`
          : `- 整书发行与尺度轨道：公开连载模式（public_serialized，尺度上限 ${config.publicPlatformCeiling.sex}/${config.publicPlatformCeiling.violence}；严守公开平台合规分寸）。`,
      );

    const activeExemplars = isStyleExemplarLibraryActive(
      filterStyleExemplarLibraryForRatingTrack(
        loadProjectStyleExemplarLibrarySync(projectPath, options?.artifacts),
        allowAdult,
      ).library,
    );
    const styleEstablished = isWritingStyleEstablished(config, styleBody, activeExemplars);
    const styleConfirmedLabel = activeExemplars
      ? '已确立（已绑定原文范段库 style-exemplars.json）'
      : config.styleConfirmed === true
        ? '已确立（styleConfirmed=true）'
        : config.styleConfirmed === false
          ? '未确立（styleConfirmed=false；首章开写前必须先与作者对齐并落盘文风）'
          : styleEstablished
            ? '已确立（兼容存量文风槽位或 style.md）'
            : '未确立（尚未配置文风槽位与 style.md；首章开写前必须先与作者对齐并落盘文风）';
    const noExemplarHint = activeExemplars
      ? ''
      : '（尚未绑定原文范段库；若作者希望模仿特定作者或整本小说的文风，可提示其前往「文风规则」页顶部「去拆书学文风」入口，导入小说用拆书轻量模式提取 12–20 段原文范段深度模仿，只学文风不带入剧情）';
    sections.push(`- 文风确立状态：${styleConfirmedLabel}${noExemplarHint}。`);

    const camera = compileCameraDiscipline(config.cameraDiscipline, {
      bookDistributionProfile: profile,
      distributionMode: targetDistMode,
      chapterOverrides: effectiveTargetOverride,
    });
    const eff = camera.effectiveConfig;
    const povLabel = POV_MODE_SHORT_LABEL[eff.pov.mode] ?? eff.pov.mode;
    const endingLabel =
      ENDING_SHORT_LABEL[eff.pacing.endingDiscipline] ?? eff.pacing.endingDiscipline;
    sections.push(
      `- 视角与镜头纪律：${povLabel}；镜头视距=${eff.pov.cameraDistance}；心理边界=${eff.mind.introspectionMode}；对白比重=${eff.dialogue.dialogueRatioTier}；推进速度=${eff.pacing.eventSpeed}/${eff.pacing.expansion}；收尾纪律=${endingLabel}（语体纯度=${eff.rhetoric.registerPurityMode}）。`,
    );

    const wordbankOverride = loadAntiClicheWordbankOverrideSync(projectPath, options?.artifacts);
    const mergedWordbank = mergeAntiClicheWordbanks(
      wordbankOverride,
      eff.rhetoric.projectCustomLexicon,
    );
    const exemptedSet = new Set([
      ...(wordbankOverride?.removeCliches ?? []),
      ...(wordbankOverride?.removeCrutchWords ?? []),
      ...(wordbankOverride?.removeFilterWords ?? []),
    ]);
    const prioritizedForbidden = Array.from(
      new Set(
        [
          ...(wordbankOverride?.addCliches ?? []),
          ...(wordbankOverride?.addCrutchWords ?? []),
          ...(eff.rhetoric.projectCustomLexicon ?? []),
          ...camera.activeForbiddenTerms,
          ...(wordbankOverride ? mergedWordbank.allPreWriteBannedTerms : []),
        ].filter((term) => term.trim().length > 0 && !exemptedSet.has(term.trim())),
      ),
    );
    if (prioritizedForbidden.length > 0)
      sections.push(
        `- 严禁使用的套话与自定义禁用词（草案/大纲/设定/正文均须规避）：${prioritizedForbidden.slice(0, 28).join('、')}。`,
      );

    const stageBits: string[] = [];
    for (const [slot, isOutlinePlanning] of [
      ['opening', true],
      ['arcTree', true],
      ['chapterTitle', false],
      ['proseNarrative', false],
      ['polishRevision', false],
    ] as const) {
      const block = compileFiveStageStyleSlot(
        config.fiveStageStyle,
        slot,
        isOutlinePlanning ? { allowAdult, isOutlinePlanning: true } : { allowAdult },
      );
      if (block) {
        const compact = block.replace(/\s+/g, ' ').trim();
        stageBits.push(compact.length > 220 ? `${compact.slice(0, 220)}…` : compact);
      }
    }
    if (stageBits.length > 0) sections.push(`- 五阶段文风基调：\n  ${stageBits.join('\n  ')}`);

    const titleDirective = compileChapterTitleDirective(config.chapterTitlePolicy, {
      allowAdult,
      chapterOverrides: effectiveTargetOverride,
      includeCandidatesInstruction: config.chapterTitlePolicy.candidateCount >= 2,
    });
    if (titleDirective) {
      const volOverrideCount = Object.keys(config.chapterTitlePolicy.volumeOverrides ?? {}).length;
      sections.push(
        `- 章名策略${volOverrideCount > 0 ? `（含 ${volOverrideCount} 个分卷专属章名覆盖）` : ''}：${titleDirective.replace(/\s+/g, ' ').trim()}`,
      );
    }

    if (allowAdult) {
      const adultRes = compileAdultIntimacyEngine(config.adultIntimacy, {
        bookDistributionProfile: profile,
        distributionPolicy: createDefaultChapterDistributionPolicy(
          effectiveTargetOverride?.distributionPolicy?.chapterKind ?? 'mainline',
          profile,
        ),
        chapterOverrides: effectiveTargetOverride,
      });
      if (adultRes.active) {
        const effectiveAdult = {
          ...config.adultIntimacy,
          ...(effectiveTargetOverride?.adultIntimacyOverride ?? {}),
        };
        const kin = effectiveAdult.physicalKinematicsCheck;
        const kinItems = kin?.enabled
          ? [
              kin.heightAndBuildDiff ? '身高体型差' : '',
              kin.weightBearingSupport ? '承重支点' : '',
              kin.fourHandsOccupationLock ? '四手占用锁' : '',
              kin.clothingStateContinuity ? '衣饰穿脱连续' : '',
            ].filter(Boolean)
          : [];
        const kinSummary = kin?.enabled ? `开启（${kinItems.join('/') || '基础校验'}）` : '关闭';
        const whiteBoxPref = effectiveAdult.whiteBoxPreferencePrompt?.trim();
        sections.push(
          `- 深度亲密与张力引擎：日常升温门禁=${adultRes.effectiveArousalGate}，美学基调=${effectiveAdult.intimacyTone}，措辞层级=${effectiveAdult.dictionTier}，耳畔ASMR=${effectiveAdult.earsideAsmr ? '开启' : '关闭'}，多节拍不快进=${effectiveAdult.multiBeatNoFastForward ? '开启' : '关闭'}，物理运动学核查=${kinSummary}${whiteBoxPref ? `；白盒偏好指令=${whiteBoxPref.slice(0, 260)}` : ''}。`,
        );
      }
    } else if (config.platformCompliantWelfare.enabled) {
      const methods = config.platformCompliantWelfare.methods;
      const activeMethods = [
        methods.safeZoneDisplacement ? '①安全锚点错位' : '',
        methods.objectiveCorrelativeImagery ? '②器物风物同构' : '',
        methods.draperyTensionFraming ? '③衣饰阻力留白' : '',
        methods.composureCrack ? '④微表情失序破防' : '',
        methods.curtainFallMorningAfter ? '⑤蒙太奇拉灯与晨起余韵' : '',
      ].filter(Boolean);
      if (activeMethods.length > 0)
        sections.push(
          `- 公开章张力分寸五法（已启用）：${activeMethods.join('、')}（机审敏感词预检=${config.platformCompliantWelfare.autoAuditRedlinePrecheck ? '开启' : '关闭'}）。`,
        );
    }
    const visibleRules = (config.conditionalFeedbackRules ?? []).filter(
      (r) => r.enabled && (allowAdult || r.ratingScope !== 'adult_only'),
    );
    if (visibleRules.length > 0 || config.ephemeralRevisionNote?.text?.trim()) {
      sections.push(
        `- 条件化修改意见：已启用 ${visibleRules.length} 条${config.ephemeralRevisionNote?.text?.trim() ? '（含 1 条待消费一次性临时意见）' : ''}。`,
      );
    }
  }
  if (targetOverride) {
    const overrideParts: string[] = [];
    if (targetOverride.povMode) overrideParts.push(`视角=${targetOverride.povMode}`);
    if (targetOverride.endingDiscipline)
      overrideParts.push(`收尾=${targetOverride.endingDiscipline}`);
    if (targetOverride.distributionPolicy?.distributionMode)
      overrideParts.push(`分发轨=${targetOverride.distributionPolicy.distributionMode}`);
    if (targetOverride.ratingCeilingOverride)
      overrideParts.push(
        `尺度=${targetOverride.ratingCeilingOverride.sex}/${targetOverride.ratingCeilingOverride.violence}`,
      );
    if (targetOverride.customChapterNotes?.trim())
      overrideParts.push(`叮嘱=${targetOverride.customChapterNotes.trim()}`);
    if (overrideParts.length > 0)
      sections.push(`- 当前目标章胶囊覆写：${overrideParts.join('；')}。`);
  } else {
    const overrideEntries = Object.entries(overridesMap);
    if (overrideEntries.length > 0) {
      const digest = overrideEntries.slice(0, 8).map(([key, ov]) => {
        const tags: string[] = [];
        if (ov.povMode) tags.push(ov.povMode);
        if (ov.distributionPolicy?.distributionMode)
          tags.push(ov.distributionPolicy.distributionMode);
        if (ov.customChapterNotes?.trim()) tags.push(ov.customChapterNotes.trim().slice(0, 40));
        return `${key}(${tags.join('/') || '局部覆写'})`;
      });
      sections.push(
        `- 单章胶囊规则登记：${digest.join('，')}${overrideEntries.length > 8 ? '…' : ''}。`,
      );
    }
  }
  if (styleBody) sections.push(`【项目文风卡（settings/style.md）】\n${styleBody}`);
  return sections.join('\n').replace(/\n{2,}---\n/g, '\n\n—\n');
}
