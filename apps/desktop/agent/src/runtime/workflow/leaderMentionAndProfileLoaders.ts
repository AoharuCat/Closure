import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveClosureConfigDir } from '../closureUserDirs';
import { logger } from '../../logger';
import { fetchRecentMentionSignalsViaTool } from '../../nodes/mention-query';
import type { NativeTurnReference } from '../../types';
import type { MentionSignalsSegment } from './types/runtimeOptionsAndLeaderTypes';
import {
  compileSettingPrefix,
  creativeBriefSchema,
  creativePreferencesSchema,
  episodeOutlinesSchema,
  type CommitmentEntry,
  type CreativePreferences,
  type EpisodeOutline,
  type SettingPrefixInput,
} from '@closure/shared-contracts';
import { computePipelineStage } from '@closure/shared-contracts/agent-tools';
import {
  loadProjectCardSchemaSync,
  resolveProjectAllowAdult,
} from '../../context/sharedStoryContext';
import { projectAssetCardSummaries } from '../researchRecommendation';
import { readProjectYamlOnce, unwrapProjectYamlForLeader } from './leaderContextLoaders';
import type {
  PipelineStageLeaderInfo,
  ProjectYamlReadResult,
} from './types/runtimeOptionsAndLeaderTypes';

export async function loadMentionSignalsForLeader(
  projectPath: string | undefined,
  opts?: {
    readonly sessionId?: string;
    readonly nativeTurnReference?: NativeTurnReference;
    readonly chapterCount?: number;
  },
): Promise<MentionSignalsSegment> {
  if (!projectPath) return { kind: 'silent' };
  const fetched = await fetchRecentMentionSignalsViaTool(projectPath, opts);
  if (fetched.kind === 'no_project' || fetched.kind === 'prep_no_scope') return { kind: 'silent' };
  if (fetched.kind === 'unavailable') return { kind: 'degraded' };
  let total = 0;
  for (const e of fetched.episodes) total += e.signals.length;
  return { kind: 'info', info: { episodes: fetched.episodes, total } };
}

const AUTHOR_PROFILE_MAX_CHARS = 8000;
const AUTHOR_PROFILE_TRUNCATION_NOTE = '（档案较长，此处仅保留最近的观察记录，更早的已略去）';

let authorProfilePathOverride: string | null = null;

export function _setAuthorProfilePathForTest(filePath: string | null): void {
  authorProfilePathOverride = filePath;
}

function getAuthorProfilePath(): string {
  return authorProfilePathOverride ?? path.join(resolveClosureConfigDir(), 'author_profile.md');
}

export async function loadAuthorProfileForLeader(): Promise<{ content: string } | null> {
  let raw: string;
  try {
    raw = await readFile(getAuthorProfilePath(), 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { content: '' };
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), path: getAuthorProfilePath() },
      'appendSessionStateNote: author profile unreadable → skip author profile',
    );
    return null;
  }
  if (raw.length <= AUTHOR_PROFILE_MAX_CHARS) return { content: raw };
  let start = raw.length - AUTHOR_PROFILE_MAX_CHARS;
  const headCode = raw.charCodeAt(start);
  if (headCode >= 0xdc00 && headCode <= 0xdfff) start += 1;
  return {
    content: `${AUTHOR_PROFILE_TRUNCATION_NOTE}\n${raw.slice(start)}`,
  };
}

// Story 8.6（design §3.2 / implement.md Step 4，第七 loader）：读 project.yaml 逐字段提取 → 跑
// computePipelineStage（shared 单源纯函数）产各站里程碑事实，供 leader（buildInteractionModeSegment
// 雷达段 + 8.5 弧段 arc_timing 分档）注入。mirror loadArcCoverageForLeader 防御三态（BOM-strip /
// malformed yaml → warn + null；字段缺省 = 合法空；「存在但形态坏」→ null 不可信不判——两态区分
// mirror loadArcCoverageForLeader 头注释）。
// growthCurveCount 单源复用 findArcCoverageGaps（computePipelineStage 内部）；settingsPresent 复用
// compileSettingPrefix 产出非空信号——与 write_chapter 就绪门同信号源（assembleChapterChainArtifacts
// 渲染 settings_context 用的同一编译器，D9「雷达预判 + gate 真值双层不架空」）。
// 范式判据（ADR-3）：纯代码存在性/计数，永不判「该不该有/够不够」——「缺什么先补什么/设定够不够」
// 归 leader LLM（pipeline-stage.ts 头注释红线）。
export async function loadPipelineStageForLeader(
  projectPath: string,
  preloaded?: ProjectYamlReadResult,
): Promise<PipelineStageLeaderInfo | null> {
  const obj = unwrapProjectYamlForLeader(
    projectPath,
    preloaded ?? (await readProjectYamlOnce(projectPath)),
    'pipeline stage',
  );
  if (!obj) return null;

  // meta.name：灵感启发式对照源（rawRequirement === 项目名 → 创建期兜底串非真灵感）。缺/坏 → undefined
  // ——启发式退化为「rawRequirement 非空即已记」，不 degraded（meta 坏不损及其他站里程碑事实，
  // computePipelineStage 对 metaName=undefined 有定义行为）。
  const metaRaw = obj.meta;
  const metaName =
    metaRaw && typeof metaRaw === 'object' && !Array.isArray(metaRaw)
      ? typeof (metaRaw as Record<string, unknown>).name === 'string'
        ? ((metaRaw as Record<string, unknown>).name as string)
        : undefined
      : undefined;

  // creative_brief 两态区分（mirror asset_cards 哲学）：**缺省** = 合法空（rawRequirement undefined →
  // 灵感未记）；**存在但非对象** = 坏 → null（不可信不判）。对象但 schema fail（手编丢 rawRequirement 等）
  // → 宽容抽取 rawRequirement 字符串（雷达里程碑事实的既有面，schema policing 非 loader 职责——mirror
  // chapter-chain-artifacts genreContract「只校验消费的字段」抽取哲学）。
  // 9.4 W2（design §4.1）：genre_tags/commitments 同源抽取但**不宽容**——它们喂题材先验行/提议站
  // （先验/提议语义数据），半解析形态不可信不判 → briefParseFailed=true 雷达单行告知（mirror
  // preferencesParseFailed 先例）。
  // CR-009（8.6 BMad CR）：yaml 显式 `creative_brief: null`（空键）归一同缺省 = 合法空——显式空键
  // 是手编/工具降级的常见形态，不再整雷达 degraded（creative_preferences 同理归一）。
  const briefValue = obj.creative_brief === null ? undefined : obj.creative_brief;
  let rawRequirement: string | undefined;
  let genreTags: string[] = [];
  let commitments: CommitmentEntry[] = [];
  let briefParseFailed = false;
  if (briefValue !== undefined) {
    if (!briefValue || typeof briefValue !== 'object' || Array.isArray(briefValue)) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml creative_brief malformed (non-object) → skip pipeline stage',
      );
      return null;
    }
    const briefParse = creativeBriefSchema.safeParse(briefValue);
    if (briefParse.success) {
      rawRequirement = briefParse.data.rawRequirement;
      // genre_tags/commitments 带 default([])：缺键 = 合法空数组（fresh 项目无题材标签常态）。
      // CR-1/2（9.4 CR 批）：schema .min(1) 只拒空串不拒纯空白——空白 tag/空洞承诺条目（type/content
      // 全空白）属假非空，会误点亮题材先验行/误压制承诺提议信号。loader 侧归一：tag trim 后滤空、
      // 承诺条目 type/content trim 后任一空即滤（数据卫生，非收窄——只清不可消费的空白形态）。
      genreTags = briefParse.data.genre_tags.map((t) => t.trim()).filter((t) => t.length > 0);
      commitments = briefParse.data.commitments.filter(
        (c) => c.type.trim().length > 0 && c.content.trim().length > 0,
      );
    } else {
      rawRequirement =
        typeof (briefValue as Record<string, unknown>).rawRequirement === 'string'
          ? ((briefValue as Record<string, unknown>).rawRequirement as string)
          : undefined;
      briefParseFailed = true;
      logger.warn(
        {
          projectPath,
          err: briefParse.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.')}: ${i.message}`)
            .join('; '),
        },
        'appendSessionStateNote: project.yaml creative_brief parse failed → genre prior/stations degraded',
      );
    }
  }

  // asset_cards：非数组 = 坏 → null；数组 raw 传（坏元素由 computePipelineStage.countAssetCards 单源
  // 跳过不计数——「存在但坏」两态区分只对整字段形态，per-element 宽容 mirror findArcCoverageGaps walk）。
  if (obj.asset_cards !== undefined && !Array.isArray(obj.asset_cards)) {
    logger.warn(
      { projectPath },
      'appendSessionStateNote: project.yaml asset_cards malformed (non-array) → skip pipeline stage',
    );
    return null;
  }
  const assetCards = Array.isArray(obj.asset_cards) ? obj.asset_cards : undefined;

  // episode_outlines：mirror loadArcCoverageForLeader（非数组/schema fail → null；缺省 = 合法空无集纲）。
  let episodes: readonly EpisodeOutline[] | undefined;
  if (obj.episode_outlines !== undefined) {
    if (!Array.isArray(obj.episode_outlines)) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml episode_outlines malformed (non-array) → skip pipeline stage',
      );
      return null;
    }
    const episodesParse = episodeOutlinesSchema.safeParse(obj.episode_outlines);
    if (!episodesParse.success) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml episode_outlines schema parse failed → skip pipeline stage',
      );
      return null;
    }
    episodes = episodesParse.data;
  }

  let preferences: CreativePreferences | undefined;
  let preferencesParseFailed = false;
  const prefsValue = obj.creative_preferences === null ? undefined : obj.creative_preferences;
  if (prefsValue !== undefined) {
    const prefsParse = creativePreferencesSchema.safeParse(prefsValue);
    if (!prefsParse.success) {
      logger.warn(
        { projectPath },
        'appendSessionStateNote: project.yaml creative_preferences parse failed → preferences degraded to standard tier (CR-008)',
      );
      preferencesParseFailed = true;
    } else {
      preferences = prefsParse.data;
    }
  }

  // world_setting / outline_v2.phases / scene_graph.nodes：raw 传 computePipelineStage（防御 walk 单源
  // 在纯函数内——非数组/坏形态归零计数）。growth_curve raw 同理（三形态宽容归一在 findArcCoverageGaps）。
  const outlineRaw = obj.outline_v2;
  const outlinePhasesRaw =
    outlineRaw && typeof outlineRaw === 'object' && !Array.isArray(outlineRaw)
      ? (outlineRaw as Record<string, unknown>).phases
      : undefined;
  const sceneGraphRaw = obj.scene_graph;
  const sceneNodesRaw =
    sceneGraphRaw && typeof sceneGraphRaw === 'object' && !Array.isArray(sceneGraphRaw)
      ? (sceneGraphRaw as Record<string, unknown>).nodes
      : undefined;

  // settingsPresent & assetCardSummaries 同步遵循项目权威双轨隔离（allowAdult + cardSchema）。
  const allowAdult = resolveProjectAllowAdult(obj, { projectPath });
  const cardSchema = loadProjectCardSchemaSync(projectPath);

  let settingsPresent: boolean;
  try {
    settingsPresent =
      compileSettingPrefix(
        {
          creative_brief: briefValue as SettingPrefixInput['creative_brief'],
          world_setting: obj.world_setting as SettingPrefixInput['world_setting'],
          asset_cards: assetCards as SettingPrefixInput['asset_cards'],
        },
        { allowAdult, ...(cardSchema ? { cardSchema } : {}) },
      ).length > 0;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'appendSessionStateNote: compileSettingPrefix threw on raw yaml values → skip pipeline stage',
    );
    return null;
  }

  const facts = computePipelineStage({
    metaName,
    rawRequirement,
    assetCards,
    worldSetting: obj.world_setting,
    outlinePhases: Array.isArray(outlinePhasesRaw) ? outlinePhasesRaw : undefined,
    sceneNodes: Array.isArray(sceneNodesRaw) ? sceneNodesRaw : undefined,
    growthCurveRaw: obj.growth_curve,
    episodeOutlines: episodes,
    creativePreferences: preferences,
    settingsPresent,
  });
  return {
    facts,
    preferences,
    preferencesParseFailed,
    genreTags,
    commitments,
    briefParseFailed,
    rawRequirement,
    // 9.6 W4（design D4.1）：真实性预检考卷输入投影——loader 内部已读 asset_cards/episode_outlines，
    // 此前只喂计数（mirror 9.5 rawRequirement 先例）。卡投影防御抽取在 projectAssetCardSummaries
    // 单源（坏元素跳过不炸整面；全龄/双轨公开态下按项目权威 allowAdult + cardSchema 剔除成人卡）。
    assetCardSummaries: projectAssetCardSummaries(assetCards, { allowAdult, cardSchema }),
    episodeTitles: episodes ? episodes.map((episode) => episode.title) : [],
  };
}
