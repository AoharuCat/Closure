import { z } from 'zod';
import { formatNarrativeEnumGuide } from '@closure/shared-contracts';
import { defineTool } from './define';
import { loadProjectCardSchemaSync } from '../context/sharedStoryContext';
import { sanitizeProjectDocForPublicTrack } from '../runtime/dualTrackCreativeSanitizer';
import { sanitizePersonaQuirksFromText } from '../prompt/personaOutputSanitizer';
import {
  PLANNER_SHARED_READONLY_TOOLS,
  buildCompactAtlasOverview,
  buildCompactWorldStateOverview,
  buildProjectAutoNamingContext,
  executePlannerDispatch,
  extractPlannerNamingInputs,
  extractTaboos,
  extractUserConstraints,
  filterAssetCardsForRatingTrack,
  resolvePlannerAllowAdult,
  serializeDocField,
  type PlannerRatingFilterOptions,
} from './dispatch-planners';

/** asset-architect 契约文件（prompts/asset-architect-agent.yaml）。 */
export const ASSET_ARCHITECT_ROLE = 'asset-architect-agent';

/**
 * asset-architect 子 agent 可见工具白名单 = 设定/关系/成长弧/世界系统表写工具 + 规划共享只读门面。
 * 严禁越权写总大纲/集纲/章节正文。
 */
export const ASSET_ARCHITECT_ALLOWED_TOOLS: readonly string[] = [
  'asset_cards_update',
  'setting_md_update',
  'relationship_graph_update',
  'growth_curve_update',
  'world_table_define',
  'world_table_mutate',
  ...PLANNER_SHARED_READONLY_TOOLS,
];

export function buildAssetArchitectVars(
  intent: string,
  projectDoc: Record<string, unknown>,
  styleBrief = '',
  projectPath?: string,
  ratingOptions?: PlannerRatingFilterOptions,
): Record<string, string> {
  const cleanIntent = sanitizePersonaQuirksFromText(intent).text;
  const allowAdult = resolvePlannerAllowAdult({
    projectDoc,
    projectPath,
    bookDistributionProfile: ratingOptions?.bookDistributionProfile,
    allowAdultOverride: ratingOptions?.allowAdult,
    sessionTrackScope: ratingOptions?.sessionTrackScope,
    targetChapterId: ratingOptions?.targetChapterId,
    chapterDistributionMode: ratingOptions?.chapterDistributionMode,
  });
  const cardSchema =
    ratingOptions?.cardSchema !== undefined
      ? ratingOptions.cardSchema
      : projectPath
        ? loadProjectCardSchemaSync(projectPath)
        : undefined;
  const safeAssetCards = filterAssetCardsForRatingTrack(projectDoc.asset_cards, {
    allowAdult,
    cardSchema,
  });
  const safeProjectDoc = sanitizeProjectDocForPublicTrack(projectDoc, {
    allowAdult,
    safeAssetCards,
  });
  const namingInputs = extractPlannerNamingInputs(safeProjectDoc, styleBrief);
  const namingCtx = buildProjectAutoNamingContext({
    assetCards: safeAssetCards,
    genreTags: namingInputs.genreTags,
    overviewText: namingInputs.overviewText,
    writingRulesText: namingInputs.writingRulesText,
    projectPath,
    allowAdult,
    cardSchema,
  });
  return {
    requirement: cleanIntent,
    creative_brief: serializeDocField(safeProjectDoc.creative_brief),
    world_setting: serializeDocField(safeProjectDoc.world_setting),
    asset_cards: serializeDocField(safeAssetCards),
    card_schema: serializeDocField(cardSchema),
    existingCastNamesDigest: namingCtx.existingCastNamesDigest,
    namingStyleGuide: namingCtx.namingStyleGuide,
    relationship_graph: serializeDocField(safeProjectDoc.relationship_graph),
    growth_curve: serializeDocField(safeProjectDoc.growth_curve),
    outline_v2: serializeDocField(safeProjectDoc.outline_v2),
    world_state_snapshot: buildCompactWorldStateOverview(safeProjectDoc),
    atlas: buildCompactAtlasOverview(safeProjectDoc),
    styleBrief,
    taboos: extractTaboos(safeProjectDoc),
    userConstraints: extractUserConstraints(safeProjectDoc),
    narrativeEnumGuide: formatNarrativeEnumGuide(),
  };
}

const ASSET_ARCHITECT_FALLBACK_HINT =
  '改在对话里按需调用 asset_cards_update / setting_md_update / relationship_graph_update / growth_curve_update / world_table_define 工具与作者共创设定';

export const dispatchAssetArchitectTool = defineTool({
  id: 'dispatch_asset_architect',
  description:
    'Hand off an author-aligned character cast, worldbuilding, relationship graph, growth curve, or custom world-table brief to the dedicated headless asset architect to batch-create or enrich structured asset cards, setting documents, relationship edges, character arcs, and world tables cleanly without chat persona leakage. Include agreed character tiers (S/A/B/C), factions, world rules, relationship tensions, and constraints in intent; existing project cards, schema, outline, and naming guides are attached automatically.',
  parameters: z.object({
    intent: z
      .string()
      .trim()
      .min(1)
      .max(8000)
      .describe(
        'Neutral, author-agreed brief for character cast, worldbuilding settings, relationships, growth arcs, or world tables to create/update in batch',
      ),
  }),
  async execute(params, ctx) {
    return executePlannerDispatch(params, ctx, {
      toolId: 'dispatch_asset_architect',
      role: ASSET_ARCHITECT_ROLE,
      allowedTools: ASSET_ARCHITECT_ALLOWED_TOOLS,
      buildVars: (intent, projectDoc, styleBrief, _danglingRefs, projectPath, ratingOptions) =>
        buildAssetArchitectVars(intent, projectDoc, styleBrief, projectPath, ratingOptions),
      fallbackHint: ASSET_ARCHITECT_FALLBACK_HINT,
    });
  },
});
