import { z } from 'zod';
import { creativeBriefSchema, worldSettingSchema } from './creativeFields/creativeBriefAndWorld';
import { outlineV2Schema, episodeOutlinesSchema } from './creativeFields/outlineV2SchemaAndHelpers';
import {
  growthCurveFieldSchema,
  pacingCurveSchema,
  emotionCurveSchema,
  infoReleaseMapSchema,
} from './creativeFields/curvesAndInfoRelease';
import { assetCardsSchema } from './creativeFields/assetCardUnionSchema';
import { relationshipGraphSchema } from './creativeFields/relationshipGraph';
import { promiseRegistrySchema } from './creativeFields/promiseRegistry';
import { sceneGraphSchema } from './creativeFields/sceneGraph';
import { creativePreferencesSchema } from './creative-preferences';
import { fieldMetadataSchema, creativeFieldKeySchema } from './creativeFields/fieldMetadata';
import { storyDecisionSchema } from './story-decision';
import { arcRegistrySchema } from './arc-registry';
import { narrativeDomainVersionSchema } from './narrative-domain';
import { persistedContentRatingTagSchema } from './contentRating';
import {
  canonMemoryPolicySchema,
  chapterKindSchema,
  distributionModeSchema,
  ratingCeilingPairSchema,
} from './writing-rules';
import { worldSimProjectConfigSchema } from './world-sim-v2';

import {
  projectMetaSchema,
  projectTranslationOriginSchema,
  projectType,
  type ProjectTranslationOrigin,
} from './project-meta';
export {
  projectMetaSchema,
  projectTranslationOriginSchema,
  projectType,
  type ProjectTranslationOrigin,
};

// ── Meta ──

// ── Novel ──

export const chapterStatusSchema = z.enum(['draft', 'generating', 'revised', 'final']);

export const sectionSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional(),
  sort_order: z.number().int(),
  content_file: z.string().min(1),
  word_count: z.number().int().nonnegative().optional(),
});

export const sceneSpanBindingSchema = z.object({
  sceneId: z.string().min(1),
  spanPos: z.number().int().nonnegative().optional(),
  spanRole: z.enum(['start', 'continue', 'close']).optional(),
});
export type SceneSpanBinding = z.infer<typeof sceneSpanBindingSchema>;

export const chapterSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  sort_order: z.number().int(),
  summary: z.string().optional(),
  /** M:N 章↔集显式挂载列表；缺失时兼容退回 sort_order === episode.index 1:1 映射。 */
  episodeRefs: z.array(z.string().min(1)).optional(),
  /** M:N 章↔跨章场景绑定元信息（声明在本章内承担的起承合段落角色与序位）。 */
  sceneSpanBindings: z.array(sceneSpanBindingSchema).optional(),
  summary_source: z.enum(['ai', 'user']).optional(),
  status: chapterStatusSchema.optional(),
  word_count: z.number().int().nonnegative().optional(),
  last_run_id: z.string().optional(),
  generated_at: z.string().datetime().optional(),
  /** 章节级标签（如显式 R18 标签，支持前置零调用增强路由）。 */
  tags: z.array(z.string().min(1)).optional(),
  /** 章节级持久内容分级标签（绑定 contentHash，供后续 O(1) 免检复用；缺省零迁移兼容）。 */
  content_rating: persistedContentRatingTagSchema.optional(),
  /** 双轨章节类型（mainline 主线章 / interlude 12.5 内部番外 / side_story 支线）。 */
  chapter_kind: chapterKindSchema.optional(),
  /** 章节展示编号（如 "12"、"12.5"、"12.6"）。 */
  display_number: z.string().max(24).optional(),
  /** 章节分发轨道（public_platform 公开连载 / internal_unlocked 本地解限）。 */
  distribution_mode: distributionModeSchema.optional(),
  /** 章节跨章记忆策略（full_canon_merge / facts_only_sanitized / isolated_if_branch）。 */
  canon_memory_policy: canonMemoryPolicySchema.optional(),
  /** 解限章或单章覆盖的尺度上限对（sex / violence）。 */
  unlocked_rating_ceiling: ratingCeilingPairSchema.optional(),
  /** 12.5 内部番外绑定的源主线章 ID。 */
  source_mainline_chapter_id: z.string().min(1).optional(),
  /** 备选章名列表。 */
  candidate_titles: z.array(z.string().min(1)).optional(),
  /** 双轨模式下供后续主线章承接的脱敏事实摘要（剥离露骨原文，仅保留关系/物品/时空变动事实）。 */
  sanitized_fact_summary: z.string().optional(),
  /** @deprecated 仅保留用于向后兼容读取旧项目 `project.yaml`；新写统一持久化至 `project.sqlite:chapter_derivation_state`。 */
  derivationStale: z.boolean().optional(),
  sections: z.array(sectionSchema).default([]),
});
export const novelChapterSchema = chapterSchema;

export const novelSchema = z.object({
  chapters: z.array(chapterSchema),
  // Story 2.6 / 4.1 Step 3：创作决策 ADR 落库（design §3.5；mirror chapters 顶层，非 creative field——
  // 发布层创作 ADR）。零 migration（additive optional：absent-in = absent-out，既有 doc 无此字段不受影响）。
  // source of truth = project.yaml；链段两入口（write-chapter / closureChainIpc）读此字段经 assemble
  // 注 story_decisions artifact → brief-compiler #8 openDecisions 消费。
  story_decisions: z.array(storyDecisionSchema).optional(),
});

// ── Script ──

export const dialogueSchema = z.object({
  id: z.string().min(1),
  character_id: z.string().min(1),
  line: z.string().min(1),
  direction: z.string().optional(),
  emotion: z.string().optional(),
});

export const sceneStatusSchema = z.enum(['draft', 'revised', 'final']);

export const sceneSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  sort_order: z.number().int(),
  summary: z.string().optional(),
  content_file: z.string().min(1),
  location_id: z.string().optional(),
  time_of_day: z.string().optional(),
  status: sceneStatusSchema.optional(),
  dialogues: z.array(dialogueSchema).optional(),
});

export const scriptSchema = z.object({
  scenes: z.array(sceneSchema),
});

// ── Storyboard ──

export const sourceRefSchema = z.object({
  module: z.enum(['novel', 'script']),
  entity_id: z.string().min(1),
});

export const shotSchema = z.object({
  id: z.string().min(1),
  sort_order: z.number().int(),
  source_ref: sourceRefSchema.optional(),
  description: z.string().min(1),
  image_prompt: z.string().optional(),
  image_url: z.string().optional(),
  duration: z.number().positive().optional(),
  camera_lens: z.enum(['macro', 'portrait', 'wide', 'ultra_wide']).optional(),
  camera_movement: z.string().optional(),
  aspect_ratio: z.enum(['16:9', '2.35:1', '4:3']).optional(),
  lighting_mood: z.enum(['natural', 'golden_hour', 'noir', 'cinematic_blue']).optional(),
});

export const storyboardSchema = z.object({
  shots: z.array(shotSchema),
});

// ── Video ──

export const clipStatusSchema = z.enum(['pending', 'generating', 'completed', 'failed']);

export const clipSchema = z.object({
  id: z.string().min(1),
  shot_id: z.string().min(1),
  sort_order: z.number().int(),
  start_time: z.number().nonnegative(),
  end_time: z.number().nonnegative(),
  video_url: z.string().optional(),
  status: clipStatusSchema.optional(),
});

export const videoSchema = z.object({
  clips: z.array(clipSchema),
});

// ── Assets ──

export const characterSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  aliases: z.array(z.string()).default([]),
  appearance: z.string().optional(),
  personality: z.string().optional(),
  backstory: z.string().optional(),
  relationships: z
    .array(
      z.object({
        character_id: z.string().min(1),
        relation: z.string().min(1),
      }),
    )
    .default([]),
});

export const locationSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string().optional(),
  description: z.string().optional(),
});

export const propSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  type: z.string().optional(),
  description: z.string().optional(),
});

export const assetsSchema = z.object({
  characters: z.array(characterSchema).default([]),
  locations: z.array(locationSchema).default([]),
  props: z.array(propSchema).default([]),
});

// ── ProjectDocument ──

export const projectDocumentSchema = z
  .object({
    narrative_domain: narrativeDomainVersionSchema.optional(),
    meta: projectMetaSchema,
    novel: novelSchema.optional(),
    script: scriptSchema.optional(),
    storyboard: storyboardSchema,
    video: videoSchema.optional(),
    assets: assetsSchema.optional(),
    // 创作字段
    creative_brief: creativeBriefSchema.optional(),
    world_setting: worldSettingSchema.optional(),
    outline_v2: outlineV2Schema.optional(),
    episode_outlines: episodeOutlinesSchema.optional(),
    // Story 8.5 D2：多角色弧是本体论事实 → array canonical（宽容读 union 归一旧单条/Record，
    // 零 migration：旧 project.yaml 原样可读，parse 输出恒 GrowthCurve[]）。design §2.1/§8。
    growth_curve: growthCurveFieldSchema.optional(),
    pacing_curve: pacingCurveSchema.optional(),
    emotion_curve: emotionCurveSchema.optional(),
    asset_cards: assetCardsSchema.optional(),
    relationship_graph: relationshipGraphSchema.optional(),
    promise_registry: promiseRegistrySchema.optional(),
    info_release_map: infoReleaseMapSchema.optional(),
    scene_graph: sceneGraphSchema.optional(),
    // Story 8.2：写手声明的弧节拍（advance/close，LLM-authored 叙事状态）。optional——无此字段 = 空
    // registry 起步（8.2 全功能 dormant 直至写手开始登记，design §8 兼容性）。
    arc_registry: arcRegistrySchema.optional(),
    // Story 8.6 D3：创作深度偏好（分项目工作方式，四轴 + note，schema 见 creative-fields.ts）。additive
    // optional 零 migration——旧项目无此键 = 未问 = 标准档（不产假偏好，design §6 兼容性）。
    creative_preferences: creativePreferencesSchema.optional(),
    // Wave 9A：世界模拟系统 V2 项目级配置（自主度档位、时间跨度阈值等；additive optional 零 migration）。
    world_sim_v2: worldSimProjectConfigSchema.optional(),
    field_metadata: z.partialRecord(creativeFieldKeySchema, fieldMetadataSchema).optional(),
  })
  .superRefine((document, context) => {
    if (document.narrative_domain)
      for (const [index, card] of (document.asset_cards ?? []).entries()) {
        if (card.relationships.length)
          context.addIssue({
            code: 'custom',
            path: ['asset_cards', index, 'relationships'],
            message:
              'Author relationships are edited only in relationship_graph after narrative-domain upgrade',
          });
      }
    const calendarWorkId = document.scene_graph?.narrativeTime?.workId;
    if (calendarWorkId !== undefined && calendarWorkId !== document.meta.id) {
      context.addIssue({
        code: 'custom',
        path: ['scene_graph', 'narrativeTime', 'workId'],
        message: 'Scene calendar plans must belong to this project work',
      });
    }
  });
