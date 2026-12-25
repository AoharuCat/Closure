import { atlasSyncProposeTool, atlasSyncReviewTool, atlasSyncApplyTool } from './atlas-sync';
import { z } from 'zod';
import {
  queryAppHelpSchema,
  workbenchRequestSchemas,
  workbenchModelDraftWriteSchema,
  assetCardActionSchema,
  applyOutlineV2Actions,
  arcLedgerUpdateRequestSchema,
  creativeFieldKeySchema,
  degradeEpisodeMentionsRequestSchema,
  endingAnchorSchema,
  episodeActionSchema,
  feedbackLedgerWriteRequestSchema,
  emotionCurveActionSchema,
  growthCurveActionSchema,
  infoReleaseActionSchema,
  majorTurningPointSchema,
  materializeChapterSummaryRequestSchema,
  openingAnchorSchema,
  outlinePhaseSchema,
  outlineV2ActionSchema,
  outlineV2Schema,
  pacingCurveActionSchema,
  plotRulerProfileSchema,
  promiseLifecycleActionSchema,
  ratingCeilingPairSchema,
  recordArcAuditRequestSchema,
  recordEpisodeMentionsRequestSchema,
  sceneGraphActionSchema,
  screenwritingBlueprintCommitInputSchema,
  hindsightDomainSchema,
  hindsightRatingScopeSchema,
  hindsightScopeSchema,
  storyDecisionActionSchema,
  storyDecisionSourceSchema,
  storyUnitSchema,
  structurePatternSchema,
  structureStrictnessSchema,
  settingMdActionSchema,
  worldGuardrailsSchema,
  worldPatchInputSchema,
  worldSliceSchema,
  worldSubjectSchema,
  visualCadencePresetSchema,
  visualDirectorPolicySchema,
  visualOperationKindSchema,
  visualProviderEngineSchema,
} from '@closure/shared-contracts';
import {
  fieldPatchEntrySchema,
  storySyncSettingMdPatchSchema,
} from '@closure/shared-contracts/server';
// Grounded-beat leaf via direct relative import：包 barrel 未导出该子路径（peer grounded-beat hunk 冻结形状，
// 避免为单个 schema 扩 subpath exports）。Mirror agent/src/tool 其他 leaf 的运行时相对引用先例。
import { atlasEditTool } from './atlas-edit';
import { atlasOperationTool } from './atlas-operation';
import { registry } from './registry';
import { workbenchRequestExecutionTool } from './workbench';
import { executeRemoteTool, remoteToolProxy } from './remote';
import { createCreativePreferencesUpdateTool } from './creativePreferencesTool';
import { browserResearchTools, mediaResearchTools } from './browser-research';
import { attachOutlineQualityGates, outlineUpdateWithQualityGates } from './outline-quality-gates';
import { sceneGraphUpdateWithDanglingGates } from './scene-graph-dangling-gates';
import { skillTool } from './skill';
import { skillResourceListTool, skillResourceReadTool } from './skill_resource';
import { unifiedRetrievalTools } from './unified-retrieval';
import { deepInquiryTools } from './deep-inquiry-tools';
import { chainConsultationTools } from './chain-consultation-tools';
import { askAuthorTool } from './ask-author';
import { endMethodologyTool } from './end-methodology';
import { spawnAgentTool } from './spawn_agent';
import { spawnAgentBgTool } from './spawn_agent_bg';
import {
  bgTaskCancelTool,
  bgTaskResultTool,
  bgTaskResumeTool,
  bgTasksStatusTool,
} from './bg-task-tools';
import { writeChapterTool } from './write-chapter';
import { requestWorldAmendmentTool } from './request-world-amendment';
import { dispatchResearcherTool } from './dispatch-researcher';
import { dispatchEpisodePlannerTool, dispatchStoryPlannerTool } from './dispatch-planners';
import { dispatchAssetArchitectTool } from './dispatch-asset-architect';
import { dispatchCouncilMemberTool, planCouncilDiscussionTool } from './dispatch-council';
import { dispatchStyleAnalyzerTool } from './dispatch-style-analyzer';
import { presentResultTool } from './present-result';
import {
  startBatchTool,
  batchStatusTool,
  endBatchTool,
  setParticipationGearTool,
} from './batch-tools';
import { cardBoardConsultTool, cardBoardDispatchTool } from './card-board-tools';
import { cardSchemaTools, relationshipGraphUpdateParamsSchema } from './card-schema-tools';
import { worldTableTools } from './world-table-tools';
import { safeDeleteTools } from './safe-delete-tools';
import { gitTimelineTools } from './git-tools';
import { registerInternalLegacyReadDelegates } from './internalLegacyDelegates';
import { discoverToolsTool } from './progressiveDisclosure';
import { drawVariantsTool } from './draw-variants';
import { safeEntityRenameTool } from './safe-entity-rename';
import { studioPromptEditTool } from './studio-prompt-edit';

/**
 * CR-craft-kb-013: the query_craft tool description injects the full
 * `formatCraftTypeVocab()` guide (value:gloss for all 9 classes + uncategorized)
 * so the LLM sees craft_type glosses and can pick / self-register a precise
 * type. This makes `formatCraftTypeVocab` a production consumer (it was zero-
 * consumer before, only referenced by its own unit test). Computed once at
 * module load; the vocab is a frozen constant so the string is stable.
 */
export function registerBuiltinTools() {
  for (const tool of [...browserResearchTools, ...mediaResearchTools]) registry.register(tool);
  registry.register(
    remoteToolProxy({
      id: 'query_app_help',
      description:
        'Query built-in help for this version of Closure by sectionId or keyword, returning bounded guidance, version, real entry points, and documentation sources. Reads bundled app help only; never reads story files, triggers actions, or grants permissions, and never infers unverified features.',
      parameters: queryAppHelpSchema,
    }),
  );
  registry.register(atlasEditTool);
  registry.register(atlasOperationTool);
  registry.register(
    remoteToolProxy({
      id: 'workbench_read',
      description:
        'Read authoritative discussion/execution mode, pending authorization questions, and active scope. Model statements cannot alter state.',
      parameters: z.object({}).strict(),
    }),
  );
  registry.register(workbenchRequestExecutionTool);
  registry.register(
    remoteToolProxy({
      id: 'workbench_read_discussion',
      description:
        'Read verbatim evidence from exact native discussion entries in the current project so drafts and summaries can be traced to source text; reading text grants no execution permission.',
      parameters: workbenchRequestSchemas.readDiscussion.omit({
        projectPath: true,
        sessionId: true,
      }),
    }),
  );
  registry.register(
    remoteToolProxy({
      id: 'workbench_write_draft',
      description:
        'Save a version-checked controlled draft for this session (available in discussion mode). May only be marked candidate, unverified, or abandoned; author confirmation belongs to the author, and drafts grant no write authority.',
      parameters: workbenchModelDraftWriteSchema.omit({ projectPath: true, sessionId: true }),
    }),
  );
  registry.register(
    remoteToolProxy({
      id: 'workbench_read_draft',
      description:
        'Read a workbench draft by exact session, draft, and version reference within the current project.',
      parameters: workbenchRequestSchemas.readDraft.omit({ projectPath: true, sessionId: true }),
    }),
  );
  registry.register(
    remoteToolProxy({
      id: 'workbench_discover_drafts',
      description:
        'Discover reusable workbench drafts across sessions in the current project; omit query or pass an empty string to list recent drafts. Excluded and deleted drafts are omitted.',
      parameters: workbenchRequestSchemas.discoverDrafts.omit({
        projectPath: true,
        sessionId: true,
      }),
    }),
  );
  // Novel manuscript & setting document operations

  registry.register(
    remoteToolProxy({
      id: 'write_file',
      description:
        'Write an auxiliary note or reference file inside the current project directory, creating subdirectories as needed. Use dedicated writing and setting tools for chapter prose and structured records.',
      parameters: z.object({
        filePath: z.string().describe('Relative path within the project directory'),
        content: z.string().describe('Text content to write'),
      }),
    }),
  );

  // Story memory (local read/write via Shell)

  registry.register(
    remoteToolProxy({
      id: 'memory_update',
      description: 'Update the story memory file with new content.',
      parameters: z.object({
        content: z.string().describe('Full YAML content for story-memory.yaml'),
      }),
    }),
  );

  // Skills — local tool that drives the workflow runtime directly
  registry.register(skillTool);
  registry.register(skillResourceListTool);
  registry.register(skillResourceReadTool);

  // 9.3 强制选择互动（task 09-22-e9-3 W2）：方法论提问回路两件——ask_author（提问原语：登记
  // 提问挂起等作者提交，runLoop 阻塞在工具上=必选不空过结构面）+ end_methodology（回路出口：
  // 结果带 activeSkillEnd 标记，loop 历史反扫/mid-run 消费据此解除白名单与纪律段）。均无副作用
  // 纯编排/标记——classifyTool 缺省 'read' 零 toolPolicy 登记（mirror spawn_agent 先例）；
  // 白名单可见性由 toolPolicy 的 methodology 内建豁免保证（D12 零配置防漏配死锁）。
  registry.register(askAuthorTool);
  registry.register(endMethodologyTool);

  // Subagents — spawn focused child sessions for specialized tasks
  registry.register(spawnAgentTool);

  registry.register(spawnAgentBgTool);
  registry.register(bgTasksStatusTool);
  registry.register(bgTaskResultTool);
  registry.register(bgTaskCancelTool);
  registry.register(bgTaskResumeTool);

  registry.register(writeChapterTool);

  registry.register(requestWorldAmendmentTool);
  registry.register(atlasSyncProposeTool);
  registry.register(atlasSyncReviewTool);
  registry.register(atlasSyncApplyTool);

  registry.register(presentResultTool);

  // ── Story 3.5：批量编排（chat-fatigue 防护）+ 参与档位 chat 入口（design §1 / §2.1 / §6）──
  //
  // leader 驱动批量（非独立 driver 进程）：start_batch 纯代码解析有序场列表 + L1 信号卡 + 落盘
  // .orison/batches.json；leader 按系统提示词批量协议段逐场判轻重（重点场 turn break 问 / 非重点调
  // 既有 write_chapter）；batch_status 与 project state 对账续跑（崩溃/咨询后「继续」）；end_batch 收口。
  // set_participation_gear = 档位三入口之一（chat 指令「切到掌舵档」）。
  //
  // 范式判据（ADR-3 / R7 红线）：场列表/信号汇编/记账/状态读写 = 纯代码（batch-planning/batch-signals/
  // batch-state）；判轻重/问什么/走向单/L0 文本 = leader LLM（prompt 批量协议段）。
  // classifyTool 默认 'read'（不在 WRITE_TOOLS/DIFF_TOOLS）→ readonly/suggest/auto 全可见；readonly /
  // discuss 权卫在 start_batch 工具内（批量产 patch 需写权）。metadata.batch/signals 供 UI BatchGroup/
  // BatchReportCard（Step 8）消费。
  registry.register(startBatchTool);
  registry.register(batchStatusTool);
  registry.register(endBatchTool);
  registry.register(setParticipationGearTool);

  // Wave 9B：受控视觉导演与提案工具（取代裸 generate_image / edit_image —— 严禁静默生图/扣费）
  registry.register(
    remoteToolProxy({
      id: 'assess_visual_opportunities',
      description:
        'Read-only assessment of visual asset gaps and illustration opportunities across the book, volume, chapter, scene, character, or location using deterministic 0-100 scoring with zero model cost, zero billing, and no file writes. Identifies which character portraits, backgrounds, lighting variants, covers, or key scene illustrations are worth proposing to the author.',
      parameters: z.object({
        scope: z
          .enum(['project', 'volume', 'chapter', 'scene', 'character', 'location'])
          .optional()
          .default('project')
          .describe('Assessment scope (defaults to project)'),
        targetId: z
          .string()
          .min(1)
          .max(200)
          .optional()
          .describe('Specific target ID such as volume, chapter, or character ID'),
        cadencePreset: visualCadencePresetSchema
          .optional()
          .describe(
            'Illustration cadence preset (e.g. illustrated_light_novel, balanced_webnovel, milestone_cg_only, minimal_cover_avatars)',
          ),
        policy: visualDirectorPolicySchema
          .optional()
          .describe('Visual director policy (auto_propose, milestone_only, or manual_only)'),
        includeCovers: z
          .boolean()
          .optional()
          .default(true)
          .describe('Include book and volume cover gap checks'),
        includeEventCgs: z
          .boolean()
          .optional()
          .default(true)
          .describe('Include chapter/scene illustration checks (color_cg and mono_sketch_plate)'),
        asOfStoryTime: z
          .string()
          .min(1)
          .max(200)
          .nullable()
          .optional()
          .describe(
            'Spoiler-safe story-time anchor; evaluates only content revealed up to this point',
          ),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'propose_visual_generation',
      description:
        'Submit a visual generation proposal draft awaiting explicit author approval (status is always awaiting_author_approval). Saves only the proposal draft and cost estimate; never invokes paid image generation or overwrites official assets directly without author approval.',
      parameters: z
        .object({
          operationKind: visualOperationKindSchema
            .optional()
            .default('generate')
            .describe(
              'Proposed visual operation kind (e.g. generate, img2img, cover_render, upscale)',
            ),
          engine: visualProviderEngineSchema
            .optional()
            .default('novelai_v5_full')
            .describe('Suggested visual generation engine'),
          title: z.string().min(1).max(300).describe('Proposal title for author review'),
          rationaleZh: z
            .string()
            .min(1)
            .max(4000)
            .describe('Author-facing rationale and composition notes'),
          targetSubjectKind: z
            .enum([
              'project',
              'volume',
              'character',
              'location',
              'item',
              'organization',
              'visual_motif',
              'scene',
              'chapter',
              'atlas_map',
              'atlas_object',
              'world_sim_event',
            ])
            .describe('Target subject kind'),
          targetSubjectId: z.string().min(1).max(200).describe('Target subject ID'),
          targetSlot: z
            .string()
            .min(1)
            .max(200)
            .describe(
              'Target visual slot (e.g. book_cover, volume_cover, portrait, master_background, event_cg)',
            ),
          promptSummaryZh: z
            .string()
            .min(1)
            .max(2000)
            .optional()
            .describe('Summary of appearance, costume, props, lighting, and composition'),
          prompt: z
            .string()
            .trim()
            .min(1)
            .max(16000)
            .optional()
            .describe('Draft positive prompt (provide prompt or compiledPrompt)'),
          compiledPrompt: z
            .string()
            .trim()
            .min(1)
            .max(16000)
            .optional()
            .describe(
              'Full compiled positive prompt for the target engine (takes precedence over prompt)',
            ),
          negativePrompt: z
            .string()
            .trim()
            .max(8000)
            .optional()
            .describe('Negative prompt excluding unwanted visual elements'),
          itemPrompts: z
            .array(
              z.object({
                subjectId: z.string().min(1).max(200).optional(),
                subjectLabel: z.string().max(200).optional(),
                compiledPrompt: z.string().trim().min(1).max(16000),
                negativePrompt: z.string().trim().max(8000).optional(),
                width: z.number().int().min(64).max(4096).optional(),
                height: z.number().int().min(64).max(4096).optional(),
                steps: z.number().int().min(1).max(50).optional(),
              }),
            )
            .max(500)
            .optional()
            .describe('Per-item compiled prompts for batch proposals'),
          sampleCount: z
            .number()
            .int()
            .min(1)
            .max(64)
            .optional()
            .default(1)
            .describe('Proposed image count (cannot exceed maxImages)'),
          maxImages: z
            .number()
            .int()
            .min(1)
            .max(500)
            .optional()
            .default(4)
            .describe('Maximum image budget ceiling for this proposal'),
          stopAnlas: z
            .number()
            .int()
            .min(0)
            .optional()
            .default(0)
            .describe('Minimum credit balance floor below which generation stops'),
          width: z
            .number()
            .int()
            .min(64)
            .max(4096)
            .multipleOf(64)
            .optional()
            .default(832)
            .describe('Proposed canvas width (multiple of 64, default 832)'),
          height: z
            .number()
            .int()
            .min(64)
            .max(4096)
            .multipleOf(64)
            .optional()
            .default(1216)
            .describe('Proposed canvas height (multiple of 64, default 1216)'),
          steps: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .describe('Suggested sampling steps (1-50)'),
          cfgScale: z
            .number()
            .min(1)
            .max(20)
            .optional()
            .describe('Suggested prompt guidance scale (1-20)'),
          sampler: z.string().trim().min(1).max(100).optional().describe('Suggested sampler name'),
          seed: z
            .number()
            .int()
            .nonnegative()
            .optional()
            .describe('Suggested non-negative random seed'),
          stylePackId: z
            .string()
            .min(1)
            .max(200)
            .optional()
            .describe('Suggested book style pack ID'),
          asOfStoryTime: z
            .string()
            .min(1)
            .max(200)
            .nullable()
            .optional()
            .describe('Spoiler-safe story-time anchor'),
        })
        .refine((v) => (v.sampleCount ?? 1) <= (v.maxImages ?? 4), {
          path: ['sampleCount'],
          message: 'sampleCount cannot exceed maxImages budget',
        }),
    }),
  );

  // Novel structure

  registry.register(
    remoteToolProxy({
      id: 'chapter_write',
      description: 'Write or update a chapter.',
      parameters: z.object({
        chapterId: z.string().describe('Chapter identifier (filename without .md)'),
        content: z.string().describe('Full chapter content in Markdown'),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'rewrite_passage',
      description:
        'Rewrite a selected passage under host-authorized direct execution: requires the host-recorded current-task execution authorization for this tool, and the passage must live in a registered chapter (pass chapterId; a non-chapter filePath target is refused). The replacement is applied in place over a verified unique anchor: originalText must quote the current text exactly and match exactly once — a missing or ambiguous match refuses the whole call. No review queue and no repeated approvals; without the authorization the call fails closed, and that refusal is not success.',
      parameters: z
        .object({
          chapterId: z
            .string()
            .optional()
            .describe(
              'Registered chapter containing the passage — the rewrite executes only inside a registered chapter',
            ),
          filePath: z
            .string()
            .optional()
            .describe(
              'Legacy non-chapter file locator — an execution targeting it is refused; pass chapterId instead',
            ),
          originalText: z.string().describe('The exact original text to be replaced'),
          replacement: z.string().describe('The new text to replace the original'),
        })
        .refine((d) => d.chapterId || d.filePath, {
          message: 'Either chapterId or filePath must be provided',
        }),
    }),
  );

  // Wave 8 P0-01：outline_update 从手写残缺旧结构改为直接引用 @closure/shared-contracts 真源
  // outlinePhaseSchema / storyUnitSchema / outlineV2Schema / outlineV2ActionSchema，彻底消除
  // phases[].{plot_mode, story_units, map_location_refs, protagonist_tier_identity, map_transition_trigger}
  // 与顶层 story_units / opening_anchor / ending_anchor 的 Zod 静默剥离，并接通增量 actions 模式
  // （对齐 applyOutlineV2Actions，局部更新绝不再覆盖清空 UI 刚填好的 story_units）。
  // 同时保留 CR-1 全量替换模式下的核心四字段必填门（phases / central_conflict / major_turning_points / ending_direction）。
  const outlineFullPayloadSchema = outlineV2Schema.extend({
    story_type: z.string().optional().describe('Story type / genre framing'),
    writing_style: z.string().optional(),
    main_goal: z.string().optional().describe('Protagonist primary goal / dramatic question'),
    phases: z
      .array(outlinePhaseSchema)
      .describe(
        'Ordered story phases / acts (supports plot_mode, story_units, map_location_refs, protagonist_tier_identity, map_transition_trigger). REQUIRED in full-replace mode: include every phase and nested story_units you want to keep (empty array only if the outline truly has no phases).',
      ),
    central_conflict: z
      .string()
      .describe(
        'REQUIRED in full-replace mode — the through-line conflict (who wants what, who opposes it, what is at stake). Never omit; echo the current value from inspect_plot({ mode: "outline" }) if unchanged.',
      ),
    major_turning_points: z
      .array(majorTurningPointSchema)
      .describe(
        'REQUIRED in full-replace mode — typed anchors: [{type: "core-anchor"|"secondary-anchor"|"fork-point", label, description?}]. Include existing anchors you want to keep (may be empty array if genuinely none).',
      ),
    ending_direction: z
      .string()
      .describe(
        'REQUIRED in full-replace mode — where the story lands (one sentence). Never omit; echo the current value from inspect_plot({ mode: "outline" }) if unchanged.',
      ),
    opening_anchor: openingAnchorSchema
      .nullish()
      .describe(
        'Optional opening anchor four-grid (premise_snapshot / inciting_conflict / protagonist_start_state / opening_hook).',
      ),
    ending_anchor: endingAnchorSchema
      .nullish()
      .describe(
        'Optional ending anchor four-grid (finale_snapshot / resolution_method / protagonist_end_state / emotional_aftertaste).',
      ),
    constraints: z.array(z.string()).optional(),
    characters: z.string().optional(),
    story_units: z
      .array(storyUnitSchema)
      .optional()
      .describe(
        'Optional root-level mid-scale story units (3–10 episode six-step arcs; prefer nesting inside phases[].story_units when phases exist, preserve existing entries on full replace).',
      ),
    arc_design_notes: z
      .string()
      .optional()
      .describe(
        'Freeform character arc sketch notes (not structured data). Use growth_curve_update for structured character growth arcs.',
      ),
    pacing_design_notes: z
      .string()
      .optional()
      .describe(
        'Freeform pacing sketch notes (not structured data). Use pacing_curve_update for structured pacing points.',
      ),
  });

  const outlineUpdateParamsSchema = z
    .object({
      outline: outlineFullPayloadSchema
        .optional()
        .describe(
          'Structured outline (outline_v2). FULL-REPLACE semantics: replaces the current outline wholesale, omitted optional fields (including story_units) are cleared. Required core: phases / central_conflict / major_turning_points / ending_direction. For partial updates, prefer `actions` instead of full replace, or call inspect_plot({ mode: "outline" }) first and send the merged complete outline.',
        ),
      actions: z
        .array(outlineV2ActionSchema)
        .min(1)
        .optional()
        .describe(
          'INCREMENTAL OutlineV2Action[] mode (PREFERRED for partial updates): bounded ops (set_meta / add_phase / update_phase / remove_phase / add_story_unit / upsert_story_unit / update_story_unit / remove_story_unit) projected via applyOutlineV2Actions without wiping existing phases or story_units.',
        ),
    })
    .refine((d) => (d.outline !== undefined) !== (d.actions !== undefined), {
      message:
        'Provide exactly one of `outline` (full-replace) or `actions` (incremental OutlineV2Action[]).',
    });

  const outlineUpdateBase = outlineUpdateWithQualityGates({
    id: 'outline_update',
    description:
      'Apply an update to the project outline under host-authorized direct execution: requires the host-recorded current-task execution authorization for this tool; once granted, the outline is written directly — no review queue and no repeated approvals. Supports TWO mutually exclusive modes: (1) INCREMENTAL `actions: OutlineV2Action[]` (PREFERRED for partial edits — set_meta / add_phase / update_phase / remove_phase / add_story_unit / upsert_story_unit / update_story_unit / remove_story_unit — safely preserves existing phases and story_units); (2) FULL-REPLACE `outline` (replaces the current outline wholesale — omitted optional fields are cleared; call inspect_plot({ mode: "outline" }) first and send the merged COMPLETE outline with required core fields: phases / central_conflict / major_turning_points / ending_direction). A locked outline field or a missing authorization refuses the call — a refusal is not success.',
    parameters: outlineUpdateParamsSchema,
  });

  registry.register({
    ...outlineUpdateBase,
    async execute(params, ctx) {
      if (params.actions !== undefined && params.outline === undefined) {
        const result = await executeRemoteTool('outline_update', params, ctx);
        if ((result.metadata as { type?: string } | undefined)?.type !== 'field_patch') {
          return result;
        }
        const metaData = (result.metadata as { data?: unknown } | undefined)?.data;
        if (metaData !== null && typeof metaData === 'object' && !Array.isArray(metaData)) {
          return attachOutlineQualityGates(result, metaData);
        }
        let currentOutline: Record<string, unknown> | null = null;
        try {
          const readRes = await executeRemoteTool('outline_read', {}, ctx);
          if (typeof readRes.output === 'string' && readRes.output.trim() !== '') {
            const parsed: unknown = JSON.parse(readRes.output);
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
              currentOutline = parsed as Record<string, unknown>;
            }
          }
        } catch {
          currentOutline = null;
        }
        try {
          const parsedCurrent = currentOutline ? outlineV2Schema.safeParse(currentOutline) : null;
          const projected = applyOutlineV2Actions(
            parsedCurrent?.success ? parsedCurrent.data : undefined,
            params.actions,
          );
          return attachOutlineQualityGates(result, projected);
        } catch {
          return result;
        }
      }
      return outlineUpdateBase.execute(params, ctx);
    },
  });

  registry.register(
    remoteToolProxy({
      id: 'overview_update',
      description:
        'Apply an update to the project overview / metadata (title, logline, synopsis, genre, theme, tone) under host-authorized direct execution: requires the host-recorded current-task execution authorization and native source validation; provided fields are written directly to the project document — no review queue and no repeated approvals. An already-current payload is reported as a no-op; a missing authorization or source mismatch refuses the call — a refusal is not success.',
      parameters: z.object({
        name: z.string().optional().describe('Project / story title'),
        logline: z.string().optional().describe('One-sentence hook'),
        synopsis: z.string().optional().describe('Short synopsis / blurb'),
        genre: z.string().optional(),
        theme: z.string().optional(),
        tone: z.string().optional(),
      }),
    }),
  );

  const [registerDecision, supersedeDecision, dropDecision] = storyDecisionActionSchema.options;
  const modelDecision = registerDecision.shape.decision.extend({
    source: storyDecisionSourceSchema.exclude(['user']).default('workbench'),
  });
  registry.register(
    remoteToolProxy({
      id: 'story_decisions_update',
      description:
        'Record or update major creative decisions (open -> decided -> superseded or dropped) such as character arc directions, plot forks, thematic trade-offs, or world laws; skip routine planning details. Requires host-recorded execution authorization for the current task, story_decisions target, and this tool. Each decision needs id, summary, reason, risk, status, and non-author source (workbench or director); author-protected decisions can only be modified through the author UI. Use register to create or finalize open decisions, supersede to record a new direction while preserving history, and drop with a reason to retire a decision.',
      parameters: z.object({
        actions: z
          .array(
            z.discriminatedUnion('op', [
              registerDecision.extend({ decision: modelDecision }),
              supersedeDecision.extend({ decision: modelDecision }),
              dropDecision,
            ]),
          )
          .min(1)
          .describe(
            'Ordered actions: register (create or update/finalize an open decision), supersede (replace direction while linking history), or drop (retire with required reason).',
          ),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Controlled by active execution authorization; cannot grant permission on its own.',
          ),
        force: z
          .literal(false)
          .optional()
          .describe(
            'Must be omitted or false; author-protected decisions require direct author edits.',
          ),
      }),
    }),
  );

  const COMMITMENT_TYPE_DESC =
    'Short natural-language commitment category in the story language (e.g., zh: "基调与节奏", "结局底线", "情感线", "爽点兑现", "时间线与正史"; en: "Pacing & Tone", "Ending"). Never use English snake_case or *_contract internal keys (e.g., tone_pacing_contract).';

  registry.register(
    remoteToolProxy({
      id: 'genre_contract_update',
      description:
        'Update the project genre contract and story guardrails under host-authorized direct execution: requires host-recorded execution authorization for the current task and this tool, writing each provided group directly (core reader commitments, world_constitution impossible rules, world_guardrails anti-collapse pillars, and genre_tags). Refuses if authorization is missing or a field is locked; refusal is not success.',
      parameters: z.object({
        genre_tags: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Genre tags replacing creative_brief.genre_tags (genre, world style, tropes, tone, audience, or length).',
          ),
        commitments: z
          .array(
            z.object({
              type: z.string().min(1).describe(COMMITMENT_TYPE_DESC),
              content: z.string().min(1).describe('Commitment statement'),
            }),
          )
          .optional()
          .describe('Core reader commitments replacing creative_brief.commitments.'),
        world_constitution: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'World constitution rules replacing world_setting.world_constitution (hard "never happens" rules).',
          ),
        world_guardrails: worldGuardrailsSchema
          .optional()
          .describe(
            'Story anti-collapse guardrails merged into world_setting.world_guardrails (presetPackId, general pillars, and genre-specific pillars).',
          ),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Controlled by active execution authorization; cannot grant permission on its own.',
          ),
      }),
    }),
  );

  registry.register(
    sceneGraphUpdateWithDanglingGates({
      id: 'scene_graph_update',
      description:
        'Apply bounded edits to the scene-graph (add/update/remove scene/edge/line) under host-authorized direct execution: the user explicitly grants the workbench execution scope up front (initial permission via the host-recorded workbench execution grant — a grant separate from the author read-scope question, which by itself confers no execution), after which edits apply directly — there is no per-edit review queue and no repeated approvals. Validation runs before the write commits; if the authorized scope is unavailable or locked, or the change would remain unapplied, the call fails closed and that refusal is not success. Prefer this over rewriting the whole graph: bounded ops are precise and reversible. Structural actions never change a scene\'s author time-plan binding: a timePlanRef cannot be added, replaced or removed through actions — including fork copies of a bound scene or removing a bound scene (unbind via planChange first) — binding and unbinding go only through planChange. When adding/updating a scene, fill assetRefs (array of asset_card ids involved in this scene — characters/locations/props/organizations that appear) so ripple-impact diagnosis can trace which scenes are affected when a setting card changes. For author calendar/time-plan changes pass planChange alone (actions empty) — a separate commit path on the author plan layer under the same authorized workbench scope (see planChange); dry-run first with inspect_plot({ mode: "scene_graph", planPreview }), which is a pure read that writes nothing. Mixing structural actions with planChange is refused.',
      parameters: z.object({
        actions: z
          .array(sceneGraphActionSchema)
          .optional()
          .describe(
            'Ordered bounded edits (required for structural edits; omit for planChange). ' +
              'ops: add_scene/update_scene/remove_scene, add_edge/remove_edge, add_line/update_line/remove_line. ' +
              'add_scene/update_scene require scene.id and accept episodeId (bind scene to episode_outlines[].id for chapter writing), title, summary, storyTime, role, lineTags, and assetRefs (asset_card id array for ripple-impact tracing). ' +
              'add_line requires BOTH line.id and line.name; add_edge requires edge.id, edge.from, edge.to, and edge.type ("CAUSAL" | "SUSPENSE"). ' +
              'update merges partial by id; remove filters by id.',
          ),
        planChange: z
          .unknown()
          .optional()
          .describe(
            'Author time-plan change to APPLY under the authorized workbench execution scope: {expectedSource, operation}. ' +
              'operation.kind: "replace" ({next: author anchors/calendars/plans, bindings: scene→plan}), ' +
              '"migrate-calendar" ({migration: {migrationId, baseRevision, nextRevision, from: current calendar ref, ' +
              'to: full next calendar definition, choices: [{anchorId, nextRevision, mode: "keep-old" | ' +
              '"preserve-coordinate" | "preserve-date"}]}}), or ' +
              '"rollback-calendar" ({receipt: a migration receipt kept from a previous result}). ' +
              'expectedSource is the source basis returned by inspect_plot({ mode: "scene_graph", authorPlans: true }) (CAS: refuses on drift). ' +
              'Writes only the author plan layer (scene_graph.narrativeTime); never rewrites chapters or extracted facts. ' +
              'Use inspect_plot({ mode: "scene_graph", planPreview }) to dry-run first; keep actions empty.',
          ),
        previewDeleteImpact: z
          .boolean()
          .optional()
          .describe(
            'When true, preview cascading impact of remove_scene on episodes, promises, and edges without writing.',
          ),
        cascadeCleanup: z
          .boolean()
          .optional()
          .describe(
            'When true while removing scenes, cascade-clean dangling cross-field references (edges and promise bindings).',
          ),
      }),
    }),
  );

  // Project

  registry.register(
    remoteToolProxy({
      id: 'list_stale_fields',
      description:
        'List all creative fields currently marked stale and needing review or recomputation after an upstream edit.',
      parameters: z.object({}),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'dismiss_stale_fields',
      description:
        'Clear stale flags on specified creative fields when the author confirms an upstream change does not affect them. Updates metadata directly without altering creative content; locked fields must be unlocked by the author first.',
      parameters: z.object({
        fields: z
          .array(creativeFieldKeySchema)
          .min(1)
          .describe(
            'Creative field keys whose stale markers should be cleared (creative_brief, world_setting, outline, episode_outlines, growth_curve, pacing_curve, emotion_curve, asset_cards, relationship_graph, promise_registry, info_release_map, or scene_graph).',
          ),
      }),
    }),
  );

  // Closure KB - hybrid retrieval over the derived index (ADR-3 / VS1 R5).
  // Read-only retrieval; classifyTool defaults it to 'read', so it is available
  // in readonly/suggest/auto sessions. Crosses to the shell via the unified
  // toolExecution channel (remoteToolProxy) - no dedicated IPC channel.
  //
  // Story 8.7 R4（S6 扩参）：status/visibility 预过滤参数 + parameters 切 shared schema 单源
  // （N5：builtin parameters = closureStoryQuerySchema 直用，handler 校验同一 schema 零漂移，
  // mirror buildWorldSnapshotRequestSchema 先例——describe 落 shared schema 随字段走）。
  //
  // Story 8.3（S4）：正文段落 + 章摘要进检索面——描述更新告知写手「找剧情不必逐章翻原文」
  // （说人话双规则：说作用不说实现；守门测试锚 builtin-catalog.test.ts）。

  // ── Story 8.7 S6（R3/R1，design §4.1）：扫描层统一目录 + 出场账三只读工具 ──
  //
  // 「找完整」地基（LLM 不知道自己不知道，采样式检索必漏——目录给穷举入口）。三件 mirror
  // query_story：remoteToolProxy → 统一 toolExecution channel（无专用 IPC/preload 面）；
  // classifyTool 默认 'read'（readonly/suggest/auto 全可用，零 toolPolicy 登记——mirror
  // query_world_state 读工具零登记先例；无 envelope 无 B01 面）。projectId 从 projectDir
  // 解析（非 tool param）。读路径零持久化副作用（handler 纯读，agent-tools.md Convention）。
  //
  // parameters = shared-contracts request schema 单源（N5：catalogEntriesRequestSchema /
  // getEntryRequestSchema / queryMentionsRequestSchema 直用——per-field describe 落 shared
  // schema，mirror buildWorldSnapshotRequestSchema 先例）。
  //
  // 🔴 描述说人话双规则（agent-tools.md，本步最高风险项）：说作用不说实现（禁 产patch/落盘/
  // field_patch/PatchReview/mirror/Story 编号/文件路径行号）；特殊名词就地解释（「实体」「出场账」
  // 开篇一句话定义；present/mentioned/gap_stats 的含义随参数/描述就地讲清）。守门测试锚定
  // builtin-catalog.test.ts（实现词汇零命中断言）。

  // ── Story 6.6 world-state derived index (ADR-14 / ADR-3) ──
  // 5 tools over the actual-track event-sourced state engine (prose → 5-axis
  // extractors → reduce → closure_world_state). Mirrors query_story via
  // remoteToolProxy (unified toolExecution channel; projectId derived from
  // projectDir in the shell handler, NOT a tool param). 3 read tools (query_* /
  // find_*) default classifyTool 'read' (readonly/suggest/auto available) —
  // Writer/leader/Reader-Audit query state. 2 write tools (write_world_events /
  // amend_world_state) are called by the extractor chain nodes (Phase C) and the
  // amendment agent; their permission model for chain-internal calls is wired in
  // Phase C (classification as 'read' here keeps them callable from the chain;
  // DEFAULT_RULES `^write_` still gates write_world_events at the permission
  // layer, amend_world_state defaults read — Phase C will resolve the chain-
  // internal permission story). source is FORCED by the handler (derived /
  // amendment), never trusted from the caller — patches omit `source`.
  // N5：worldPatchInputSchema 用 shared-contracts 单源（world-state.ts，去内联重定义避漂移）。handler 入参
  // 校验 + 此处 tool 描述共用同 schema（DRY，mirror query_story closureStoryQuerySchema 模式）。per-field
  // describe 走 shared schema 形态（tool-level description 已覆盖用法语义，足够 LLM 调用）。
  const worldSliceInputSchema = worldSliceSchema
    .omit({ projectId: true })
    .describe('Story-time slice container holding a storyTime and its state patches');
  const worldSubjectInputSchema = worldSubjectSchema.describe(
    'Subject registration for first-time appearances (id and type required; name and sourceCardId optional)',
  );

  // query_world_state：reduce 一个 subject 在某虚构时刻的状态（Writer 写下一章知已建立状态）。

  // query_world_slice：列出切面（timeline），可按主体/类型/时间收窄。

  // find_world_refs：反查指向某主体的引用（关系只存一边）。

  // write_world_events：提取器派生 events 写入（source='derived' 由 handler 强制）。
  registry.register(
    remoteToolProxy({
      id: 'write_world_events',
      description:
        'Write prose-derived state patches into the world state ledger (source=derived). Rewriting the same slice.id replaces its patches cleanly for idempotent re-extraction, and subjects registers newly introduced entities.',
      parameters: z.object({
        slice: worldSliceInputSchema,
        patches: z
          .array(worldPatchInputSchema)
          .describe('State patches for this slice (source is assigned by the system)'),
        subjects: z
          .array(worldSubjectInputSchema)
          .default([])
          .describe('New subjects introduced in this slice'),
      }),
    }),
  );

  // amend_world_state：修补 Agent 裁决后写覆盖层（source='amendment' 由 handler 强制）。
  registry.register(
    remoteToolProxy({
      id: 'amend_world_state',
      description:
        'Write a verified amendment overlay onto the world state (source=amendment, layered over derived events) once confirmed consistent with chapter prose. Existing amendments are preserved during re-extraction and only cleared on an explicit full backfill reset.',
      parameters: z.object({
        slice: worldSliceInputSchema,
        patches: z
          .array(worldPatchInputSchema)
          .describe('Amendment overlay patches (source is assigned by the system)'),
        subjects: z
          .array(worldSubjectInputSchema)
          .default([])
          .describe('Subjects referenced by this amendment'),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'materialize_chapter_summary',
      description:
        'Materialize a chapter state summary and checkpoint into derived storage (idempotent upsert per episodeId). Called automatically during chapter finalization; rarely needed manually.',
      parameters: materializeChapterSummaryRequestSchema,
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'record_episode_mentions',
      description:
        'Record character and entity appearances for an episode into the mention ledger by merging writer declarations, world-state presence, literal prose mentions, and planned appearances, and store the episode synopsis. Replaces prior records for that episode; called automatically during chapter finalization.',
      parameters: recordEpisodeMentionsRequestSchema,
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'degrade_episode_mentions',
      description:
        "Downgrade an episode's mention ledger to conservative mechanical evidence after prose revisions, removing writer-declared entries and marking the synopsis as potentially stale. Called automatically during revision workflows.",
      parameters: degradeEpisodeMentionsRequestSchema,
    }),
  );

  // query_cognition：查某角色 @ storyTime 的认知（CognitionGraph per-character 视图）。

  // query_cognition_graph：查某 storyTime 下所有角色的认知（CognitionGraph per-scene 物化视图）。

  // info_release_map_read：读 project.yaml 信息释放计划（目标轨 creative field），可按场景/章收窄。

  // info_release_map_update：bounded action 写 InfoReleaseMap 条目（mirror scene_graph_update）。
  registry.register(
    remoteToolProxy({
      id: 'info_release_map_update',
      description:
        'Apply bounded edits (add_entry, update_entry, remove_entry) to the information release plan under host-authorized direct execution. Writes directly once execution authorization is granted and propagates version/stale metadata; refuses if authorization is missing or the field is locked.',
      parameters: z.object({
        actions: z
          .array(infoReleaseActionSchema)
          .describe(
            'Ordered bounded edits: add_entry or update_entry (full entry with id and sceneRef required), or remove_entry (entryId). Upserts by id; remove is idempotent.',
          ),
      }),
    }),
  );

  // ── Story 6.5 Promise ledger（ADR-3 / ADR-14 / design §2 / §5 方案 C）──
  // promise_registry 是 creative field（project.yaml，mirror foreshadow_registry + InfoReleaseMap sibling），
  // 跨双轨（目标轨 debt + planned beats / 实际轨 factual beats）。涌现登记由实际轨驱动（promise-emergence-node：
  // 提取→纯代码 gap 检测→LLM 登记→经 promise_ledger_update 写 creative field）。非 closure_* 派生表。
  // Mirror info_release_map_* via remoteToolProxy（统一 toolExecution channel；projectId 从 projectDir 解析，非
  // tool param）。tool ID 须精确匹配 Phase C shell handler 注册（toolExecution.ts: register('query_promise', ...)
  // + register('promise_ledger_update', ...)）——remoteToolProxy 按 id 路由。
  // 下游消费：promise-emergence-node（登记 + 避重复登记）/ 4.4 cross-arc 完整性维 / leader。

  // query_promise：读 project.yaml promise_registry（promises + beats），可按 sceneId/episodeId 收窄。读工具。
  // parameters = shared queryPromiseRequestSchema（grounded-beat 冻结形状：sceneId?/episodeId? +
  // projection?: 'source-occurrences' + budget?: readEvidenceBudget；arc 侧同形状经 queryArcRequestSchema）。

  // promise_ledger_update：bounded action 写 promise_registry（mirror info_release_map_update）。
  registry.register(
    remoteToolProxy({
      id: 'promise_ledger_update',
      description:
        'Apply bounded edits (add_promise, add_beat, update_beat, remove_promise, remove_beat) to the foreshadowing and reader-promise ledger under host-authorized direct execution. Writes directly once execution authorization is granted; refuses if authorization is missing or the field is locked.',
      parameters: z.object({
        actions: z
          .array(promiseLifecycleActionSchema)
          .describe(
            'Ordered bounded edits: add_promise (id, title, summary required; optional firstBeat), add_beat (promiseId, sceneRef, kind), update_beat (beatId, patch), remove_promise (promiseId, cascades beats), or remove_beat (beatId). Beats upsert idempotently by (promiseId, sceneRef).',
          ),
      }),
    }),
  );

  // query_arc：读 project.yaml arc_registry（写手声明的弧节拍），可按 episodeId/arcRef 收窄 + 最近窗
  // cap 200 beats。读工具。

  // arc_ledger_update：bounded action 写 arc_registry（mirror promise_ledger_update）。
  registry.register(
    remoteToolProxy({
      id: 'arc_ledger_update',
      description:
        'Apply bounded edits (add_beat with episodeId, episodeIndex, arcRef, arcKind [volume|line|growth], and action [advance|close]; close requires grounding prose quote) to the narrative arc beat ledger under host-authorized direct execution. Upserts idempotently by (arcRef, episodeId, action); refuses if authorization is missing or the field is locked.',
      parameters: arcLedgerUpdateRequestSchema,
    }),
  );

  // query_arc_summary：读物化弧审快照（closure_arc_summary DERIVED——关口大审/停滞专注审产物），缺省每弧
  // 最新一行。读工具。

  // record_arc_audit：arc-audit-agent 产物落 closure_arc_summary DERIVED 表（write_chapter post-settle
  // 程序化调用，非 LLM 直接调；autoApply 语义——DERIVED 快照可 drop 重建，无人审语义）。
  registry.register(
    remoteToolProxy({
      id: 'record_arc_audit',
      description:
        'Store a volume or arc audit summary and its six-dimension findings (idempotent upsert by arc_ref, audit_kind, and to_episode_index). Called automatically during chapter post-settlement.',
      parameters: recordArcAuditRequestSchema,
    }),
  );

  // growth_curve_update：编辑角色成长弧（每角色一条：出发状态/创伤缺憾/想要与需要/转折点/终点）。
  registry.register(
    remoteToolProxy({
      id: 'growth_curve_update',
      description:
        'Edit character growth arcs defining how each character transforms from start_state through wound_or_lack, desire, need, and turning_points (optionally anchored to episodes via linked_episode_ids) toward end_state. Multiple character arcs may progress and overlap in parallel. Supports add_curve (creates or updates provided fields), update_curve, and remove_curve.',
      parameters: z.object({
        actions: z
          .array(growthCurveActionSchema)
          .min(1)
          .describe(
            'Ordered actions: add_curve (character_id and start_state required; merges provided fields if arc exists), update_curve (character_id and patch; identity immutable), or remove_curve (character_id).',
          ),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Controlled by active execution authorization; cannot grant permission on its own.',
          ),
      }),
    }),
  );

  // pacing_curve_update：编辑节奏设计曲线（每个 refId 一点的张弛设计，与情绪曲线同构）。
  registry.register(
    remoteToolProxy({
      id: 'pacing_curve_update',
      description:
        'Edit the narrative pacing curve by setting tension intensity (0-10) and optional informationDensity, actionLevel, recoveryLevel, and note for any episode, chapter, or scene refId. Supports add_point, update_point, and remove_point.',
      parameters: z.object({
        actions: z
          .array(pacingCurveActionSchema)
          .min(1)
          .describe(
            'Ordered actions: add_point or update_point (refId and intensity 0-10 required; optional informationDensity, actionLevel, recoveryLevel, note), or remove_point (refId).',
          ),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Controlled by active execution authorization; cannot grant permission on its own.',
          ),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'emotion_curve_update',
      description:
        "Edit the scene-level target emotion curve by setting sceneMood, sceneVad coordinates, present characters' emotional states, and notes for each scene refId. Supports add_point, update_point, and remove_point; chapter-level mood targets belong in dialogue rather than this curve.",
      parameters: z.object({
        actions: z
          .array(emotionCurveActionSchema)
          .min(1)
          .describe(
            'Ordered actions: add_point or update_point (refId required; optional sceneMood, sceneVad, characters, note), or remove_point (refId).',
          ),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Controlled by active execution authorization; cannot grant permission on its own.',
          ),
      }),
    }),
  );

  // episode_outlines_update：编辑集纲（单一写通道两驱动——episode-planner 主产 + leader 直改）。
  registry.register(
    remoteToolProxy({
      id: 'episode_outlines_update',
      description:
        'Edit episode outlines bridging the master outline and chapter drafting (roughly one episode per chapter). Each episode tracks id, index, title, purpose, summary, core_event, character_progressions ({characterId, from, to}, aligned with turning_points.linked_episode_ids), emotional_beats, pacing_beats, foreshadowing, payoffs, hook, phase_ref (referencing outline phases), plus optional unit_ref, unit_phase, conflict_chain, climax_stakes_card, selling_point_beat, freeform_override, and intentional_variance_reason. Supports add_episode (rejects duplicate id), update_episode, and remove_episode.',
      parameters: z.object({
        actions: z
          .array(episodeActionSchema)
          .min(1)
          .describe(
            'Ordered actions: add_episode (complete episode with id, index, title required; duplicate id rejected), update_episode (episodeId + patch; pass null to clear phase_ref), or remove_episode (episodeId; reports remaining downstream references).',
          ),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Controlled by active execution authorization; cannot grant permission on its own.',
          ),
        previewDeleteImpact: z
          .boolean()
          .optional()
          .describe(
            'When true, preview cascading impact of remove_episode on scenes, promises, growth arcs, and dependent episodes without writing.',
          ),
        cascadeCleanup: z
          .boolean()
          .optional()
          .describe(
            'When true while removing episodes, cascade-clean dangling cross-field references (scenes, promises, growth arcs, and dependsOn).',
          ),
      }),
    }),
  );

  // creative_brief_update：灵感入档 + 创作基调 + 商业核心卖点 + 对读者的核心承诺（冷启动第一问与商业定盘的写入端）。
  // commitments 双通道（e9-followup D-B1）：本工具灵感对话期字段级写入；深化重构走 genre_contract_update。
  // Wave 8 P0-02 + V3：放行 core_selling_point / reader_desire_substitute / primary_plot_modes /
  // structure_strictness / plot_ruler_profile（单源分布区间 schema）/ selling_point_keywords。
  registry.register(
    remoteToolProxy({
      id: 'creative_brief_update',
      description:
        'Record or update the project creative brief and positioning: rawRequirement (verbatim author inspiration), genre, genre_tags, theme, tone, audience, length, structure_pattern, core_selling_point, reader_desire_substitute, primary_plot_modes (1-3 core progression modes), selling_point_keywords, structure_strictness (commercial_tight, balanced_organic, or literary_freeform), plot_ruler_profile, taboos, userConstraints, and reader commitments. Updates only provided fields while preserving others; use genre_contract_update for world_constitution or full contract refactors. Changes are presented for author approval by default and apply directly under authorized execution.',
      parameters: z.object({
        updates: z
          .object({
            genre: z.string().optional().describe('Primary genre'),
            genre_tags: z
              .array(z.string().min(1))
              .optional()
              .describe('Complete list of genre tags (replaces existing tags; pass [] to clear)'),
            theme: z.string().optional().describe('Central theme of the story'),
            tone: z.string().optional().describe('Overall narrative tone'),
            audience: z.string().optional().describe('Target readership'),
            length: z.string().optional().describe('Planned story length'),
            structure_pattern: structurePatternSchema
              .optional()
              .describe(
                'Story structure skeleton: anchor-single, lotus-converging, main-sub-dual, progressive-jigsaw, parallel-weak, triple-interactive, webnovel-prerequisite-ladder, webnovel-dual-interleave, webnovel-mystery-foreshadow-web, webnovel-ensemble-faction-weave, or blank. Omit if undecided.',
              ),
            rawRequirement: z
              .string()
              .optional()
              .describe('Verbatim initial author inspiration preserved without rewriting'),
            core_selling_point: z
              .string()
              .optional()
              .describe('One-sentence core selling point and hook'),
            reader_desire_substitute: z
              .string()
              .optional()
              .describe(
                'Core emotional wish or fantasy readers experience through the protagonist',
              ),
            primary_plot_modes: z
              .array(z.string().min(1))
              .optional()
              .describe('1-3 primary plot progression modes'),
            selling_point_keywords: z
              .array(z.string().min(1))
              .optional()
              .describe('Optional reminder keywords for core selling points'),
            structure_strictness: structureStrictnessSchema
              .optional()
              .describe(
                'Structural pacing strictness: commercial_tight, balanced_organic (default), or literary_freeform',
              ),
            plot_ruler_profile: plotRulerProfileSchema
              .optional()
              .describe(
                'Optional flexible pacing distribution profile (min/p25/p75/max and variance_note)',
              ),
            taboos: z
              .array(z.string())
              .optional()
              .describe('Content explicitly forbidden in this story'),
            userConstraints: z.array(z.string()).optional().describe('Special author constraints'),
            commitments: z
              .array(
                z.object({
                  type: z.string().min(1).describe(COMMITMENT_TYPE_DESC),
                  content: z.string().min(1).describe('One-sentence promise to readers'),
                }),
              )
              .optional()
              .describe('Full replacement list of core reader commitments'),
          })
          .describe('Fields to update; omitted fields remain unchanged'),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Controlled by active execution authorization; cannot grant permission on its own.',
          ),
      }),
    }),
  );

  // creative_preferences_update：作者工作方式偏好五轴 + 备注（含写后同步深度）。
  registry.register(createCreativePreferencesUpdateTool());

  // author_profile_update：作者档案观察笔记（跨项目沟通层，隔几次互动记一笔，append-only）。
  registry.register(
    remoteToolProxy({
      id: 'author_profile_update',
      description:
        "Append a concise cross-project observation note about the author's writing habits, experience level, or communication preferences to calibrate future explanations and questions. Append-only; never store project-specific plot or character lore here. Presented for author approval by default.",
      parameters: z.object({
        note: z
          .string()
          .min(1)
          .max(4000)
          .describe('Short single-observation sentence about the author'),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Controlled by active execution authorization; cannot grant permission on its own.',
          ),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'feedback_ledger_write',
      description:
        "Write chapter review and verification findings into the cross-chapter feedback ledger for the next chapter's director setup. Overwrites by episode and key; called automatically at chapter completion.",
      parameters: feedbackLedgerWriteRequestSchema,
    }),
  );

  // 小说作品本地文稿版本快照（Manuscript Version History via local Git）
  registry.register(
    remoteToolProxy({
      id: 'git_status',
      description:
        'Inspect local version status for the current story project, listing modified or unsaved chapter manuscripts, project metadata, and setting documents.',
      parameters: z.object({}),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'git_log',
      description:
        'View recent local version history snapshots for the current story project (chapter finalizations and setting revisions).',
      parameters: z.object({
        depth: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Maximum number of historical snapshots to return (default 20)'),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'git_commit',
      description:
        'Save all current modified and new manuscripts, outlines, and settings in the project directory as a local version snapshot. Check git_status first to verify the scope of changes.',
      parameters: z.object({
        message: z.string().describe('Revision summary for this snapshot'),
        author: z
          .object({
            name: z.string(),
            email: z.string(),
          })
          .optional()
          .describe('Optional snapshot author attribution'),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'git_diff',
      description:
        'Show unsaved changes in chapter manuscripts and setting documents since the latest local snapshot.',
      parameters: z.object({
        filepath: z
          .string()
          .optional()
          .describe('Optional relative path to inspect a single chapter or setting file'),
      }),
    }),
  );

  // ── Story 3.6 WP3（R1 / design D8）：wiki 研究 read 工具 ──
  // 站点注册表驱动（shell research/wikiSites.ts：moegirl-cn 官方 opensearch 前缀 +
  // moegirl-uk 镜像 list=search 全文）。Mirror query_craft：remoteToolProxy → 统一
  // toolExecution channel（无专用 IPC）；classifyTool 默认 'read'（readonly/suggest/auto
  // 全可用）；网络全在 shell handler（agent 纯编排零网络，spec/agent/agent-tools.md 注入
  // 边界）——netFetch 吃系统代理 + per-host 节流 + never-throws 友好降级。
  registry.register(
    remoteToolProxy({
      id: 'wiki_search',
      description:
        'Search enabled wiki sites (merged and deduplicated by default), returning article titles, URLs, and snippets. Official Moegirl uses title-prefix search while mirrors support full-text search; Bilibili Wiki (BWIKI) supports automatic sub-wiki matching or explicit site="bwiki:<game_code>". Note that CJK titles often contain full-width parentheses; pass the exact returned title to wiki_read.',
      parameters: z.object({
        query: z
          .string()
          .min(1)
          .describe('Search query (title prefix on official Moegirl, full-text on mirrors)'),
        site: z
          .string()
          .optional()
          .describe(
            "Site ID: 'moegirl-cn', 'moegirl-uk', 'zhwiki', 'enwiki', 'prts', 'bwiki', 'bwiki:<subwiki>', or 'auto' (default)",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Maximum results to return (default 10, max 50)'),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'wiki_read',
      description:
        'Read the full text of a wiki article with project research-cache-pool reuse (instant 0-network hit when cached; pass refresh=true to force network refetch). Returns cleaned wikitext (default 64,000 chars per window, customizable via maxChars) plus section outline and nextOffset for unlimited paginated continuation, and supports focus keyword paragraph extraction. Automatically persists the full cleaned article into the project research cache pool.',
      parameters: z.object({
        title: z
          .string()
          .min(1)
          .describe(
            'Exact article title (obtain from wiki_search, preserving full-width parentheses)',
          ),
        site: z
          .string()
          .optional()
          .describe("Site ID (default 'moegirl-cn'; falls back to other enabled sites on failure)"),
        offset: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe(
            'Character offset for paginated continuation of long wiki articles (default 0)',
          ),
        focus: z
          .string()
          .min(1)
          .optional()
          .describe('Keywords to extract matching sections/paragraphs with surrounding context'),
        maxChars: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            'Maximum characters to return per window (default 64000; pass larger values for full long entries)',
          ),
        refresh: z
          .boolean()
          .optional()
          .describe(
            'Set true to bypass the project research cache pool and refetch live from the wiki',
          ),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'web_search',
      description:
        'Search the web across multiple free engines in parallel (built-in metasearch engine, Bing, DuckDuckGo, Yahoo, Exa free tier, anonymous AnySearch, and Baidu), merging and ranking results by consensus. Automatic search uses free engines only; set pool="api" or "hybrid" to include explicitly enabled paid engines. Supports up to 3 query variants, domain include/exclude filters, ranking focus (balanced/research/fresh), and X or Reddit sources. Prefer wiki_search for encyclopedia entries.',
      parameters: z.object({
        query: z.string().min(1).describe('Primary search query'),
        limit: z
          .number()
          .int()
          .positive()
          .max(30)
          .optional()
          .describe('Maximum results (default 10, max 30)'),
        queries: z
          .array(z.string().trim().min(1))
          .max(3)
          .optional()
          .describe('Up to 3 extra query variants searched alongside query'),
        includeDomains: z
          .array(z.string().trim().min(1))
          .max(10)
          .optional()
          .describe('Restrict results to these domains (e.g. github.com)'),
        excludeDomains: z
          .array(z.string().trim().min(1))
          .max(10)
          .optional()
          .describe('Exclude results from these domains (takes precedence over includeDomains)'),
        ranking: z
          .enum(['balanced', 'research', 'fresh'])
          .optional()
          .describe('Ranking preference: balanced (default), research, or fresh'),
        pool: z
          .enum(['free', 'api', 'hybrid'])
          .optional()
          .describe('Engine pool: free (default), api (enabled paid engines only), or hybrid'),
        source: z
          .enum(['web', 'x', 'web+x', 'reddit', 'web+reddit'])
          .optional()
          .describe('Result source: web (default), x, web+x, reddit, or web+reddit'),
        subreddits: z
          .array(
            z
              .string()
              .trim()
              .regex(/^(?:r\/)?[A-Za-z0-9_]{2,21}$/),
          )
          .max(5)
          .optional()
          .describe('Up to 5 target subreddits'),
        xMode: z
          .enum(['keyword', 'semantic', 'user'])
          .optional()
          .describe('X search mode when source includes x: keyword, semantic, or user'),
        username: z
          .string()
          .trim()
          .regex(/^@?[a-zA-Z0-9_]{1,15}$/)
          .optional()
          .describe('Target X handle (for xMode=user or author filtering)'),
        fromDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Inclusive UTC start date (YYYY-MM-DD) for X/Reddit results'),
        toDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe('Exclusive UTC end date (YYYY-MM-DD) for X/Reddit results'),
        allowedXHandles: z
          .array(
            z
              .string()
              .trim()
              .regex(/^@?[a-zA-Z0-9_]{1,15}$/),
          )
          .max(20)
          .optional()
          .describe(
            'Keep posts only from these X handles (max 20, mutually exclusive with excludedXHandles)',
          ),
        excludedXHandles: z
          .array(
            z
              .string()
              .trim()
              .regex(/^@?[a-zA-Z0-9_]{1,15}$/),
          )
          .max(20)
          .optional()
          .describe(
            'Exclude posts from these X handles (max 20, mutually exclusive with allowedXHandles)',
          ),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'web_fetch',
      description:
        'Fetch a public http/https webpage and convert HTML to clean Markdown with project research-cache-pool reuse (pass refresh=true to force network refetch). Supports focus keyword filtering and unlimited windowed pagination with offset/nextOffset (default 64,000 chars, max 500,000; long pages include a table of contents for targeted offset jumps). Automatically persists full cleaned Markdown into the project research cache pool.',
      parameters: z.object({
        url: z.string().min(1).describe('Public http/https URL to fetch'),
        maxChars: z
          .number()
          .int()
          .positive()
          .max(500_000)
          .optional()
          .describe('Maximum characters to return (default 64000, max 500000)'),
        focus: z
          .string()
          .min(1)
          .optional()
          .describe('Keywords to extract matching paragraphs with surrounding context'),
        offset: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe('Character offset for targeted continuation'),
        refresh: z
          .boolean()
          .optional()
          .describe(
            'Set true to bypass the project research cache pool and refetch live from the web',
          ),
        redditComments: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe('Maximum Reddit archive comments sample (default 50, max 200)'),
        xThread: z
          .boolean()
          .optional()
          .describe(
            'When fetching an X post URL, true attempts to load thread replies (default false)',
          ),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'render_page',
      description:
        'Capture a rendered webpage in a hidden sandboxed browser, returning full textContent (default 64,000 chars with offset/focus pagination, including collapsible or hidden text) and segmented scroll screenshots saved for follow-up visual inspection via analyze_image. Works in both discussion/readonly and execution modes.',
      parameters: z.object({
        url: z.string().min(1).describe('Public http/https URL to render and capture'),
        expandCollapsibles: z
          .boolean()
          .optional()
          .describe('Force-expand collapsible page sections via CSS (default false)'),
        includeText: z
          .boolean()
          .optional()
          .describe('Include extracted textContent channel (default true)'),
        offset: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe('Character offset for paginated continuation of extracted rendered text'),
        focus: z
          .string()
          .min(1)
          .optional()
          .describe('Keywords to filter matching paragraphs from rendered text'),
        maxChars: z
          .number()
          .int()
          .positive()
          .max(500_000)
          .optional()
          .describe('Maximum characters to return for rendered text (default 64000, max 500000)'),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'parse_document',
      description:
        'Parse a local project document into Markdown (supports PDF, DOCX, EPUB via derived Markdown, TXT, and MD via a project-relative filePath). Reuses materials/.derived/<stem>.md when available and supports offset/focus/pageRange pagination (default 64,000 chars, max 500,000) so long books can be read completely. Static reference directories (materials/, research/, references/) are readable even in 0-chapter cold-start projects.',
      parameters: z.object({
        filePath: z
          .string()
          .min(1)
          .describe(
            'Project-relative path to the document (e.g. materials/book.epub or research/guide.pdf)',
          ),
        maxChars: z
          .number()
          .int()
          .positive()
          .max(500_000)
          .optional()
          .describe('Maximum characters to return per window (default 64000, max 500000)'),
        offset: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe('Character offset for paginated continuation of long documents (default 0)'),
        focus: z
          .string()
          .min(1)
          .optional()
          .describe('Keywords to extract matching paragraphs with surrounding context'),
        pageRange: z
          .string()
          .min(1)
          .optional()
          .describe('Optional PDF page range selector (e.g. "1-10" or "5,8-12")'),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'promote_research_cache',
      description:
        'Promote a cached wiki/web/deep-inquiry entry from the current project research cache pool into durable project materials (<project>/materials/online/) and index it automatically so it appears in the Materials library. Identify the entry by cacheKey, url, or title.',
      parameters: z.object({
        cacheKey: z
          .string()
          .min(1)
          .optional()
          .describe('Exact research cache key (e.g. wiki:moegirl-cn:... or url:https://...)'),
        url: z.string().min(1).optional().describe('Original or final URL of the cached entry'),
        title: z
          .string()
          .min(1)
          .optional()
          .describe('Article/page title to locate in the project research cache pool'),
        siteId: z
          .string()
          .min(1)
          .optional()
          .describe('Optional wiki siteId when locating by title'),
        category: z
          .enum(['community-wiki', 'criticism', 'author-interview', 'other'])
          .optional()
          .describe('Optional online material category label'),
      }),
    }),
  );

  // ── Story 3.6 WP7（R11 / design D5）：analyze_image 研究 read 工具 ──
  // 单图视觉分析：imagePath（项目内相对路径）或 imageUrl（公网 http/https）二选一 + prompt
  // （写清要图做什么：OCR 识别文字 / 描述画面 / 提取设定信息等）。视觉模型已配置时直接后台
  // 分析返回文本；未配置时返回 manual 导出协议（图已存本地 + 复制剪贴板 + suggestedPrompt）——
  // 把协议原样转告用户手动分析，等结果贴回对话再继续，绝不自行编造图片内容。
  // Mirror wiki_* / parse_document：remoteToolProxy → 统一 toolExecution channel（无专用 IPC）；
  // classifyTool 默认 'read'（readonly/suggest/auto 全可用）；视觉调用全在 shell 侧 WP1 vision
  // seam（runVisionAnalysis 三层分派），agent 纯编排零网络（spec/agent/agent-tools.md 注入边界）。
  registry.register(
    remoteToolProxy({
      id: 'analyze_image',
      description:
        'Analyze an image for OCR text extraction, scene description, or setting details according to prompt. Provide either imagePath (project-relative path) or imageUrl (public http/https URL). Uses the configured vision model when available; otherwise returns manual-mode handoff instructions with the saved image and suggested prompt so the user can inspect it externally and paste results back into chat.',
      parameters: z
        .object({
          imagePath: z.string().min(1).optional().describe('Project-relative image path'),
          imageUrl: z
            .string()
            .min(1)
            .optional()
            .describe('Public http/https image URL (up to 10MB)'),
          prompt: z
            .string()
            .min(1)
            .describe(
              'Specific analysis instruction (e.g. OCR text, describe composition, or extract character details)',
            ),
        })
        .refine((d) => Boolean(d.imagePath || d.imageUrl), {
          message: 'imagePath 或 imageUrl 必须提供其一',
        }),
    }),
  );

  // ── 联网研究媒体扩展工具：无字幕音视频语音转写（media_transcribe）与公开视频取证（video_fetch_evidence）──
  registry.register(
    remoteToolProxy({
      id: 'media_transcribe',
      description:
        'Transcribe a local project audio or video file without external subtitles into timestamped SRT cues (provide materialId or project-relative filePath). Supports online speech APIs or local offline Whisper for spans up to 15 minutes per call, saving the generated .srt file under materials/.derived/asr/ and returning timed cues.',
      parameters: z
        .object({
          materialId: z
            .string()
            .min(1)
            .optional()
            .describe('Registered project media material ID (provide materialId or filePath)'),
          filePath: z
            .string()
            .min(1)
            .optional()
            .describe('Project-relative audio/video path (provide materialId or filePath)'),
          range: z
            .object({
              startMs: z.number().int().min(0).describe('Start offset in milliseconds'),
              endMs: z
                .number()
                .int()
                .positive()
                .describe('End offset in milliseconds (max 15-minute span per call)'),
            })
            .optional()
            .describe('Optional time segment for long media'),
          language: z
            .string()
            .min(1)
            .max(32)
            .optional()
            .describe('Optional language code (e.g. zh, ja, en; auto-detected if omitted)'),
          mode: z
            .enum(['auto', 'api', 'local'])
            .optional()
            .describe(
              'Transcription engine mode: auto (follow settings), api (online), or local (offline Whisper)',
            ),
          maxCues: z
            .number()
            .int()
            .min(1)
            .max(1000)
            .optional()
            .describe('Maximum cues returned per call (default 200)'),
          maxBytes: z
            .number()
            .int()
            .min(1024)
            .max(256_000)
            .optional()
            .describe('Maximum response bytes per call (default 64000)'),
        })
        .refine((d) => Boolean(d.materialId || d.filePath), {
          message: 'materialId 或 filePath 必须提供其一',
        }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'video_fetch_evidence',
      description:
        'Fetch public subtitles or a reference video clip (up to 150MB) from a public http/https video page (such as Bilibili or YouTube) into the project materials/ folder using local yt-dlp. Default auto mode fetches public subtitles without downloading video when available; otherwise downloads a reference clip for follow-up media_transcribe. Public links only, with no login cookies.',
      parameters: z.object({
        url: z.string().min(1).describe('Public http/https video page URL'),
        mode: z
          .enum(['auto', 'subtitles', 'video'])
          .optional()
          .describe(
            'Fetch mode: auto (subtitles first, then video), subtitles only, or video clip directly',
          ),
        subLangs: z
          .string()
          .min(1)
          .max(120)
          .optional()
          .describe('Preferred subtitle language pattern (default zh.*,ja.*,en.*,all)'),
        maxCues: z
          .number()
          .int()
          .min(1)
          .max(1000)
          .optional()
          .describe('Maximum subtitle cues returned per call (default 200)'),
        maxBytes: z
          .number()
          .int()
          .min(1024)
          .max(256_000)
          .optional()
          .describe('Maximum subtitle bytes returned per call (default 64000)'),
      }),
    }),
  );

  // ── Story 3.6 WP8（R4 / design D12）：researcher 深研究派发 leader tool（local tool）──
  // leader 深研究（多源/多跳/需综合）经此派发 researcher 子 agent（隔离上下文跑研究工具，蒸馏
  // 报告回传，不灌 leader 对话史）。挂载 = 路线 b（design D12 fallback，mirror 3.4 diagnose_impacts）：
  // shell createWorkflowRuntime() 空参无 externalSkillRoots（agentIpc.ts:69），.orison/agents/
  // 是项目级用户目录——无 app 级 agents root 可挂 → prompts/researcher-agent.yaml（ADR-4 单契约源）
  // + runAgentWithExplicitSystem allowedTools 白名单（研究只读工具，无写权限）。
  // 快查（单点事实）leader 直调 wiki_*/web_* 工具，不经此 tool（DEFAULT_CLOSURE_PROMPT Research 段）。
  registry.register(dispatchResearcherTool);
  registry.register(dispatchStoryPlannerTool);
  registry.register(dispatchEpisodePlannerTool);
  registry.register(dispatchAssetArchitectTool);

  // ── 9.8 创作模式 W2（design §2.1-§2.2 / D2/D5）：议会成员派发工具（local tool）──
  // 多模型多视角设定讨论的成员派发件：leader 按协议段形态库选定形态后，同一条消息对每位成员
  // 各发一次（runLoop 同轮并行批即 fan-out，N≤3 协议自律）。成员 = prompts/council-member-agent.yaml
  // （ADR-4 单契约源 + CONTRACTS[] 双表示）+ 只读查询面白名单（叶子执行者，无写/无派发）；
  // modelOverride（pool:<名>/显式 ref）透传 W1 派发缝，实收 ref 经 resolvedModelRef 回传（候选
  // 模型署名数据源）。classifyTool 默认 'read'（编排类，mirror dispatch_story_planner——成员无
  // 写动作可外溢，ask_author 挂起中拉人合法）。
  registry.register(planCouncilDiscussionTool);
  registry.register(dispatchCouncilMemberTool);
  registry.register(dispatchStyleAnalyzerTool);

  // save_craft_doc：研究结论策展入全局 craft KB（~/.orison/craft-kb/，跨项目参考库非项目数据）。
  // 写 research/<slug>.md（frontmatter id/craft_type/tags/source=URL+检索日期/source_note）→ shell
  // 直接 reindex → query_craft 即刻可检回。craft_type 开放 string（9 类词表先验非门禁，mirror
  // query_craft）。classifyTool='write'（toolPolicy WRITE_TOOLS——显式写用户库，readonly/suggest
  // 不可用 mirror write_file；skill-VM 路径 permission DEFAULT_RULES write/ask）。
  registry.register(
    remoteToolProxy({
      id: 'save_craft_doc',
      description:
        'Save curated writing craft knowledge or research notes into the global cross-project craft library (searchable immediately via search_craft). Stores Markdown content with frontmatter metadata (id, craft_type, tags, source URL and retrieval date). Suggested craft_type vocabulary: payoff, golden_finger, genre_playbook, trope, pacing, power_system, pattern, character_design, scene_craft, or custom types.',
      parameters: z.object({
        craft_type: z
          .string()
          .min(1)
          .describe(
            'Craft category from the suggested craft_type vocabulary or a custom category name',
          ),
        title: z.string().min(1).describe('Document title used for filename slug and indexing'),
        content: z.string().min(1).describe('Markdown body of the craft guide or research note'),
        tags: z
          .array(z.string().min(1))
          .optional()
          .describe('Orthogonal tags for filtering and retrieval'),
        sourceUrl: z.string().min(1).optional().describe('Source URL for provenance tracking'),
        sourceNote: z
          .string()
          .min(1)
          .optional()
          .describe('Optional provenance note (license, reliability, cross-check summary)'),
        filename: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Optional custom filename slug (auto-derived from title; adds -2 suffix on conflict)',
          ),
      }),
    }),
  );

  // asset_cards_update：设定卡策展——研究产出（wiki/原作资料）落进本项目的 8 类 typed 设定卡。
  // bounded action（mirror scene_graph_update）→ field_patch 人审 → fieldSyncBridge 落盘 +
  // assetCardsWatcher reindex → query_story 检回。classifyTool='diff'（toolPolicy DIFF_TOOLS；
  // UI agentDiffSlice.WRITE_TOOLS 路由 → PatchReviewPanel）。批量重建归同1.2/拆书 E10（互补不重叠）。
  //
  // Story 2.2 WP-D（design §5.1）：autoApply 双档落盘（第 4 例，mirror emotion_curve_update /
  // setting_md_update DW-4）——auto 档（permissionMode==='auto'，KD1 复用档位不加旋钮）leader 传
  // autoApply=true → shell withProjectLock + onFieldEdited(source:'agent') 直接落盘（assetCardsWatcher
  // dir-watch 自动 reindex）；缺省/false → field_patch envelope 走 PatchReview 人审（3.6 行为不变）。
  registry.register(
    remoteToolProxy({
      id: 'asset_cards_update',
      description:
        'Apply bounded edits (add_card, update_card, remove_card, set_card_lock, accept_ai_supplement, revert_ai_supplement) to project setting cards (character, location, prop, organization, rule, visual_motif, lore, golden_finger) under host-authorized direct execution. Requires host-recorded execution authorization; edits are indexed immediately and respect card locks (core_identity or full_card return LOCKED_CARD_PROTECTED on protected edits). add_card requires id, type, and name (store character relationships in relationship_graph rather than inside cards); update_card shallow-merges fields; remove_card is idempotent; set_card_lock may only tighten protection (unlocking or downgrading full_card to core_identity requires manual author UI action).',
      parameters: z.object({
        actions: z
          .array(assetCardActionSchema)
          .min(1)
          .describe(
            'Ordered bounded edits: add_card (id, type, name required; duplicate id refused), update_card (cardId + shallow patch; id/type immutable), remove_card (cardId; refuses locked cards), set_card_lock (tighten lock only; unlocking requires author UI), accept_ai_supplement (cardId), or revert_ai_supplement (cardId).',
          ),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Controlled by active execution authorization; cannot grant permission on its own.',
          ),
        previewDeleteImpact: z
          .boolean()
          .optional()
          .describe(
            'When true, preview cascading impact of remove_card on scenes, relationship graph, promises, growth arcs, and other cards without writing.',
          ),
        cascadeCleanup: z
          .boolean()
          .optional()
          .describe(
            'When true while removing cards, cascade-clean dangling cross-field and cross-card references.',
          ),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'setting_md_update',
      description:
        'Apply bounded section edits to long-form setting documents (settings/<settingId>.md) under host-authorized direct execution. Operations: create_file (new document with title and content), replace_span, insert_after, remove_span, and update_meta (frontmatter type, tags, linked_entities). Quotes must match current text verbatim (provide prefix/suffix context to disambiguate repeated text); any failed anchor rejects the whole batch. Use for detailed lore essays; use asset_cards_update for structured cards and genre_contract_update for genre commitments.',
      parameters: z.object({
        settingId: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Target setting document slug (required for span edits and update_meta; optional for create_file)',
          ),
        actions: z
          .array(settingMdActionSchema)
          .min(1)
          .describe(
            'Ordered bounded edits applied atomically; any missing or ambiguous quote anchor rejects the entire call',
          ),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Controlled by active execution authorization; cannot grant permission on its own.',
          ),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'story_sync_apply',
      description:
        'Apply post-chapter story-sync merge patches that feed newly improvised prose details back into project setting fields (max 8 patches per call; rejects promise_registry and drops stale-version patches). Invoked during chapter finalization; use asset_cards_update or setting_md_update for regular setting edits.',
      parameters: z.object({
        runId: z.string().min(1).describe('Chapter workflow run ID for provenance tracking'),
        patches: z
          .array(fieldPatchEntrySchema)
          .describe('Merge patches extracted from chapter prose targeting allowed creative fields'),
        settingMdPatches: z
          .array(storySyncSettingMdPatchSchema)
          .optional()
          .describe('Optional surgical setting_md patches guarded by section locks'),
        autoApply: z.boolean().optional().describe('Controlled by active execution authorization.'),
        chapterNote: z.string().optional().describe('Optional chapter provenance note'),
      }),
    }),
  );

  // request_style_input: open dialog for author writing-style excerpt submission (read-only UI tool).
  registry.register(
    remoteToolProxy({
      id: 'request_style_input',
      description:
        'Open a dialog asking the author to paste a writing style reference excerpt (at least 300 characters) with optional notes. Submitted excerpts return as a user message for follow-up style analysis via dispatch_style_analyzer. If the author cancels or skips, ask in normal conversation instead of fabricating samples.',
      parameters: z.object({
        prompt: z
          .string()
          .min(1)
          .transform((v) => v.slice(0, 300))
          .optional()
          .describe(
            'Optional dialog prompt guiding what kind of prose excerpt to paste (truncated to 300 chars)',
          ),
      }),
    }),
  );

  // ── Stage 2（Misaka v0.19.29 CardOwner 通用看板 & R40 已完成卡只读追问）──
  // 纯只读编排工具（零作品文件直写副作用，classifyTool='read'）：委托 NativeDialoguePorts 宿主端口，
  // 未接线环境返回清晰结构化降级提示。
  registry.register(cardBoardDispatchTool);
  registry.register(cardBoardConsultTool);

  registry.register(
    remoteToolProxy({
      id: 'configure_writing_style_and_rules',
      description:
        'List global presets or configure project writing style and content rules (settings/writing-rules.json), including built-in five-stage style suites (applyBuiltInSuiteId), natural-language style instructions, custom style slots, per-volume chapter title patterns, camera discipline, platform content ceilings, and cross-book presets. Applying a suite or style automatically sets styleConfirmed=true. Safety rule: switching between all-ages and adult R18 tracks can never be self-approved by an agent (confirmedByUser=true is ignored and refused); instead report the impact summary and direct the human author to confirm in app settings while existing chapters remain untouched.',
      parameters: z.object({
        action: z
          .enum(['apply', 'list_presets'])
          .optional()
          .describe(
            'Pass list_presets to list global presets without modifying project config; omit or pass apply to update rules',
          ),
        applyBuiltInSuiteId: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Apply a built-in five-stage style suite ID (sets styleConfirmed=true; R18 suites are refused on all-ages projects)',
          ),
        instruction: z
          .string()
          .optional()
          .describe('Natural-language style or rule instruction from the author'),
        projectContentMode: z
          .enum(['all_ages', 'r18'])
          .optional()
          .describe(
            'Content rating mode shorthand (all_ages or r18; switching tracks requires manual confirmation in app settings)',
          ),
        bookDistributionProfile: z
          .enum(['public_serialized', 'dual_track_hybrid', 'adult_native_r18'])
          .optional()
          .describe('Book distribution rating profile'),
        publicPlatformCeiling: ratingCeilingPairSchema
          .partial()
          .optional()
          .describe('Public platform content ceiling (e.g. { sex: "S2", violence: "V2" })'),
        styleConfirmed: z
          .boolean()
          .optional()
          .describe(
            'Explicit style confirmation flag (automatically set to true when configuring style)',
          ),
        applyPresetId: z.string().optional().describe('Global preset ID to apply to this project'),
        volumeTitleOverride: z
          .object({
            phaseId: z.string().min(1).describe('Volume phase ID matching outline.phases[].id'),
            enabled: z.boolean().optional(),
            presetCardId: z.string().optional(),
            customRulePrompt: z
              .string()
              .max(500)
              .optional()
              .describe('Volume-specific chapter title pattern rule (canonical key)'),
            patternInstruction: z
              .string()
              .max(500)
              .optional()
              .describe('Alias for customRulePrompt'),
            minChars: z.number().int().min(1).max(40).optional(),
            maxChars: z.number().int().min(2).max(60).optional(),
            exampleTitles: z
              .array(z.string())
              .optional()
              .describe(
                'Example chapter titles for this volume (exempt matching punctuation/length rules)',
              ),
            antiCloneMode: z.enum(['diverse_hooks', 'fixed_pattern_vary_core']).optional(),
          })
          .optional()
          .describe('Shortcut to configure per-volume chapter title patterns'),
        fiveStageStyle: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Structured patch for five-stage style slots'),
        chapterTitlePolicy: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Structured patch for chapter title policy'),
        cameraDiscipline: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Structured patch for camera discipline rules'),
        platformCompliantWelfare: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Structured patch for platform-compliant tension techniques'),
        adultIntimacy: z
          .record(z.string(), z.unknown())
          .optional()
          .describe('Structured patch for adult-track intimacy scene settings'),
        saveAsPreset: z
          .object({
            presetId: z.string().min(1),
            name: z.string().min(1),
            description: z.string().optional(),
          })
          .optional()
          .describe('Save updated rules as a reusable cross-book global preset'),
        confirmedByUser: z
          .boolean()
          .optional()
          .describe(
            'Legacy field ignored for cross-track rating switches; human confirmation in app settings is mandatory',
          ),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'review_episode_batch',
      description:
        'Run a single-pass pre-writing multi-episode health check on episode outlines (at most one model call with deterministic structural fallback). Evaluates pacing, cross-chapter causality, opening/ending anchors, foreshadowing setup/payoff, power consistency, hook variety, volume title rules, and story anti-collapse guardrails, returning prioritized diagnostics and targeted per-episode suggestions.',
      parameters: z.object({
        phaseId: z
          .string()
          .optional()
          .describe('Volume phase ID (omit to inspect across book episodes)'),
        rangePreset: z
          .enum(['first_5', 'first_10', 'first_15', 'current_phase_all', 'custom_range'])
          .optional()
          .describe('Episode range preset (default first_10)'),
        episodeIds: z
          .array(z.string().min(1))
          .optional()
          .describe('Explicit list of episode IDs to review'),
        triggerSource: z
          .enum(['workbench_auto', 'outline_panel_manual', 'agent_tool'])
          .optional()
          .describe('Trigger source tag'),
      }),
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'run_audit_rescue',
      description:
        'Run surgical platform-compliance rewriting on a serialized chapter: saves a lossless uncut snapshot first, locates flagged passages, and generates metaphor or safe-displacement rewrite candidates while guaranteeing zero edits outside targeted spans and optional word-count ratio preservation ([0.85, 1.15]). Defaults to applyToChapter=false (preview only); pass applyToChapter=true with write authorization to write selected candidates back.',
      parameters: z.object({
        chapterId: z.string().min(1).describe('Target chapter ID (e.g. ch-0008)'),
        platformRejectionReason: z
          .string()
          .optional()
          .describe('Platform moderation rejection message or note'),
        platformHitKeywords: z
          .array(z.string())
          .optional()
          .describe('Flagged keywords reported by the platform'),
        manualRanges: z
          .array(
            z.object({
              startOffset: z.number().int().nonnegative(),
              endOffset: z.number().int().positive(),
              note: z.string().optional(),
            }),
          )
          .optional()
          .describe('Optional manual character offset ranges to rewrite'),
        preferredStrategy: z
          .enum([
            'imagery_metaphor',
            'safe_zone_displacement',
            'curtain_montage',
            'violence_sensitive_soft',
          ])
          .optional()
          .describe('Preferred rewrite strategy (default imagery_metaphor)'),
        strictnessLevel: z
          .enum(['standard_platform', 'strict_jjwxc_like'])
          .optional()
          .describe('Moderation strictness level'),
        preserveWordCount: z
          .boolean()
          .optional()
          .describe('Enforce [0.85, 1.15] replacement length ratio on edited spans (default true)'),
        applyToChapter: z
          .boolean()
          .optional()
          .describe(
            'Default false returns preview candidates and uncut snapshot only; true writes selected candidates to the chapter',
          ),
        selectedCandidateIds: z
          .array(z.string())
          .optional()
          .describe('Explicit candidateId selections per anchor'),
      }),
    }),
  );

  // Wave 6：6 大统一只读检索门面（保留全部底层 33 只读工具以维持向后兼容）。
  // W3A Phase 1/2/3: 6 unified readonly facades (threshold=0) + discover_tools + co-creation tools + internal-only legacy delegates
  for (const unifiedTool of unifiedRetrievalTools) {
    registry.register(unifiedTool);
  }
  registry.register(discoverToolsTool);
  registry.register(
    remoteToolProxy({
      id: drawVariantsTool.id,
      description: drawVariantsTool.description,
      parameters: drawVariantsTool.parameters,
    }),
  );
  registry.register(
    remoteToolProxy({
      id: safeEntityRenameTool.id,
      description: safeEntityRenameTool.description,
      parameters: safeEntityRenameTool.parameters,
    }),
  );
  registry.register(studioPromptEditTool);
  registerInternalLegacyReadDelegates();

  for (const deepInquiryTool of deepInquiryTools) {
    registry.register(deepInquiryTool);
  }

  for (const consultationTool of chainConsultationTools) {
    registry.register(consultationTool);
  }

  for (const t of [cardSchemaTools, worldTableTools, safeDeleteTools, gitTimelineTools].flat()) {
    registry.register(t);
  }
  registry.register(
    remoteToolProxy({
      id: 'sync_chapter_state',
      description:
        "Resynchronize a revised chapter's latest prose back into project story state: refreshes world state, character mention ledger, promise and arc beats, chapter summary, prose quality checks, and setting sync suggestions, then clears the chapter's stale flag. Call after manual edits, chapter_write, rewrite_passage, or run_audit_rescue (requires execution authorization).",
      parameters: z.object({
        chapterId: z
          .string()
          .min(1)
          .optional()
          .describe(
            'Target chapter ID (provide chapterId or episodeId; resolves pending stale chapter if omitted)',
          ),
        episodeId: z
          .string()
          .min(1)
          .optional()
          .describe('Corresponding episode ID when chapterId is unknown'),
        autoApply: z
          .boolean()
          .optional()
          .describe(
            'Apply extracted setting updates directly under active execution authorization',
          ),
      }),
    }),
  );
  registry.register(
    remoteToolProxy({
      id: 'review_existing_chapter',
      description:
        'Run an independent quality review and prose lint pass on an already-written chapter without re-running generation or editing chapter text. Returns prioritized findings with actionable revision suggestions, and recommends run_audit_rescue if platform compliance risks are detected.',
      parameters: z.object({
        chapterId: z.string().min(1).describe('Existing chapter ID to review (e.g. ch-0001)'),
        episodeId: z
          .string()
          .min(1)
          .optional()
          .describe('Optional corresponding episode ID to cross-check plot and promise payoffs'),
        revisionScope: z
          .enum(['surgical', 'whole_chapter_reshape'])
          .optional()
          .describe(
            'Optional revision breadth: surgical (default) or guarded whole_chapter_reshape',
          ),
      }),
    }),
  );
  registry.register(
    remoteToolProxy({
      id: 'relationship_graph_apply',
      description:
        'Synchronize character and faction relationship deltas extracted from chapter prose into the project relationship graph while respecting locked nodes and edges. Called automatically during chapter post-settlement.',
      parameters: relationshipGraphUpdateParamsSchema,
    }),
  );
  registry.register(
    remoteToolProxy({
      id: 'screenwriting_blueprint_commit',
      description:
        'Atomically commit conversational screenwriting consensus in a single locked transaction: conception (creative_philosophy, coreSellingPoint, tone, taboos, pinnedCraftGuideIds, proseScaleCalibration), character dramaticBone & fourBeatJourney (respecting locked character core fields), box-script volume/unit/episode budgets, scene upserts with craftBlueprint (auto-syncing episode.sceneRefs and mirroring infoGapHook to info_release_map), story decision ADR, and Hindsight craftPreferences. Requires execution/auto authorization; fails closed on 00000 sandbox and R18 dual-track violations.',
      parameters: screenwritingBlueprintCommitInputSchema,
    }),
  );

  registry.register(
    remoteToolProxy({
      id: 'record_author_opinion',
      description:
        'Persist, retract, or change scope for declarative author craft opinions, prose style rules, narrative/dialogue redlines, and revision preferences in the Hindsight memory engine (use /learn only for multi-step repeatable workflows). Supports action="retain" (default, creates an authoritative author_explicit directive & refreshes mental models), action="retract" (soft-retracts with optional anti-relearn tombstone), and action="promote_scope" (adjusts chapter/project/global scope; adult_only memories are strictly forbidden from global scope). Requires execution/auto authorization; fails closed on 00000 sandbox and dual-track violations.',
      parameters: z.object({
        action: z
          .enum(['retain', 'retract', 'promote_scope'])
          .optional()
          .default('retain')
          .describe('Operation to perform: retain (default), retract, or promote_scope'),
        content: z
          .string()
          .trim()
          .min(1)
          .max(2000)
          .optional()
          .describe(
            'Declarative author craft/prose rule or preference (required when action="retain")',
          ),
        positiveReplacement: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .nullable()
          .optional()
          .describe('Optional concrete positive replacement action paired with a prohibition'),
        domain: hindsightDomainSchema
          .optional()
          .default('prose_style')
          .describe(
            'Memory domain: prose_style, narrative_craft, character_voice, world_canon, opening_hook, or global_habit',
          ),
        scope: hindsightScopeSchema
          .optional()
          .default('project')
          .describe('Effective scope for retain: chapter, project, or global'),
        ratingScope: hindsightRatingScopeSchema
          .optional()
          .describe(
            'Optional content rating scope: general or adult_only (never allowed in global or all-ages projects)',
          ),
        chapterId: z
          .string()
          .trim()
          .min(1)
          .nullable()
          .optional()
          .describe('Target chapter ID when scope="chapter"'),
        entityRefs: z
          .array(z.string().trim().min(1))
          .max(16)
          .optional()
          .describe('Optional referenced character or entity IDs'),
        canonicalKey: z
          .string()
          .trim()
          .min(1)
          .max(160)
          .optional()
          .describe('Optional canonical deduplication/supersede key'),
        locked: z
          .boolean()
          .optional()
          .describe('Set true to lock this author opinion against automatic overrides'),
        asDirective: z
          .boolean()
          .optional()
          .describe('Whether to compile immediately as an active directive (default true)'),
        unitId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Target memory unit ID (for retract or promote_scope)'),
        directiveId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Target directive ID (for retract)'),
        reason: z.string().trim().max(500).optional().describe('Reason for retracting an opinion'),
        recordAntiRelearnTombstone: z
          .boolean()
          .optional()
          .describe(
            'Record an anti-relearn tombstone on retract so auto-evolution will not re-add it',
          ),
        restoreSupersededId: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Optional prior unit ID to restore when retracting'),
        targetScope: hindsightScopeSchema
          .optional()
          .describe('New target scope (chapter, project, or global) when action="promote_scope"'),
      }),
    }),
  );
}
