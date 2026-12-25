import {
  handleAtlasAgentOperation,
  readAtlasAgentOperationResult,
  captureAtlasAgentOperationParent,
} from '../atlas/agentOperation';
import {
  assertNativeEnhancedToolVisible,
  currentNativeEnhancedSolverVisibility,
} from '../runtime/piDurable/nativeEnhancedVisibility';
import {
  readCurrentRootAtlasGate,
  hasCurrentRootAtlasStep,
  isAtlasBootstrapOperationInput,
} from '../atlas/agentOperationProof';
/** Tool Execution Layer — unified entry point for all Agent tool calls. */
import { acceptNativeChapterCandidateHandler } from './nativeChapterCandidateApply';
import { currentRetrievalQuerySession } from '@closure/storage-engine/db/retrievalQuerySession';
import {
  classifyTool,
  currentChainNodeScope,
  currentNativeChapterOperation,
  readLeaderPersonaConfig,
  sanitizePersonaQuirksFromPayload,
  shouldSanitizeToolArgs,
  type NativeTurnReference,
} from '@closure/desktop-agent';
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import {
  ALL_DEEP_INQUIRY_TOOL_IDS,
  DEEP_INQUIRY_COMMAND_TOOL_IDS,
  doesEffectiveRatingTrackAllowAdult,
  foldPathForDenyOrKey,
  isConditionalReadonlyToolInvocation,
  isToolAllowedInShadowBranch,
  shouldExcludeChapterFromTrack,
  type NativeReadContext,
  type ChapterAcceptArtifact,
  type NarrativeReadUsage,
} from '@closure/shared-contracts';
import {
  assertNotShowcaseSandboxBilling,
  assertNotShowcaseSandboxWrite,
  readProjectChapterTrackMetadata,
  resolveProjectEffectiveRatingTrack,
  runWithShadowRatingTrackClamp,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { chapterIdOfChapterFilePath } from '../db/mentionLedgerDegrade';
import { narrativeReadUsage } from '../graphRag/narrativeReadUsage';
import { isColdStartZeroChapterProject } from './toolHandlers/authorReferenceRead';
import { resolveSessionTrackScope } from './dualTrackShellHelpers';
import { applyWorkbenchDescription, usesWorkbenchDescription } from './workbenchApply';
import {
  assertWorkbenchSourceEffectSupported,
  workbenchEffectTargets,
} from '@closure/shell-core/core/workbenchEffects';
import { withWorkbenchWriteGuard } from '@closure/shell-core/core/workbenchWriteGuard';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import { browserResearchHost } from '../research/browserHost';
import { getLogger } from '@closure/shell-core/logger';
import {
  workbenchReadDiscussionHandler,
  workbenchReadHandler,
  workbenchRequestExecutionHandler,
  workbenchWriteDraftHandler,
  workbenchReadDraftHandler,
  workbenchDiscoverDraftsHandler,
} from './toolHandlers/workbenchHandlers';

import { queryAppHelpHandler } from './toolHandlers/appHelpHandlers';
// Handlers
import {
  readFileHandler,
  writeFileHandler,
  listFilesHandler,
  searchHandler,
  chapterArchiveReadHandler,
  materialLibraryReadHandler,
} from './toolHandlers/fileHandlers';
import {
  chapterListHandler,
  chapterReadHandler,
  chapterWriteHandler,
  rewritePassageHandler,
} from './toolHandlers/chapterHandlers';
import { outlineReadHandler, outlineUpdateHandler } from './toolHandlers/outlineHandlers';
import { sceneGraphReadHandler, sceneGraphUpdateHandler } from './toolHandlers/sceneGraphHandlers';
import { overviewUpdateHandler } from './toolHandlers/overviewHandlers';
import { genreContractUpdateHandler } from './toolHandlers/genreContractHandlers';
import {
  assessVisualOpportunitiesHandler,
  proposeVisualGenerationHandler,
  generateImageHandler,
  editImageHandler,
} from './toolHandlers/imageHandlers';
import {
  gitStatusHandler,
  gitLogHandler,
  gitCommitHandler,
  gitDiffHandler,
  gitCreateCheckpointHandler,
  proposeGitRestoreHandler,
} from './toolHandlers/gitHandlers';
import {
  deleteImpactPreviewHandler,
  proposeSafeDeleteHandler,
  proposeChapterRollbackHandler,
} from './toolHandlers/safeDeleteHandlers';
import {
  projectMetaHandler,
  projectStructuredReadHandler,
  memoryQueryHandler,
  memoryUpdateHandler,
  skillHandler,
  listStaleFieldsHandler,
  dismissStaleFieldsHandler,
} from './toolHandlers/projectHandlers';
import { sessionHistoryReadHandler } from './toolHandlers/sessionRecallHandlers';
import { queryStoryHandler, queryRelationsHandler } from './toolHandlers/closureHandlers';
import {
  craftCatalogReadHandler,
  craftDocReadHandler,
  craftTermsReadHandler,
  deconCanonReadHandler,
  queryCraftHandler,
} from './toolHandlers/closureCraftHandlers';
import {
  catalogEntriesHandler,
  getEntryHandler,
  queryMentionsHandler,
} from './toolHandlers/catalogHandlers';
import {
  degradeEpisodeMentionsHandler,
  recordEpisodeMentionsHandler,
} from './toolHandlers/mentionLedgerHandlers';
import {
  infoReleaseMapReadHandler,
  infoReleaseMapUpdateHandler,
} from './toolHandlers/infoReleaseHandlers';
import {
  emotionCurveReadHandler,
  emotionCurveUpdateHandler,
  growthCurveReadHandler,
  pacingCurveReadHandler,
} from './toolHandlers/emotionCurveHandlers';
import {
  promiseLedgerUpdateHandler,
  queryPromiseHandler,
} from './toolHandlers/promiseLedgerHandlers';
import {
  arcLedgerUpdateHandler,
  queryArcHandler,
  queryArcSummaryHandler,
  recordArcAuditHandler,
} from './toolHandlers/arcLedgerHandlers';
import { fitSourceOccurrenceOutputBudget } from './toolHandlers/groundedBeatOccurrences';
import {
  amendWorldStateHandler,
  buildWorldSnapshotHandler,
  findWorldRefsHandler,
  materializeChapterSummaryHandler,
  queryChapterSummaryHandler,
  queryCognitionGraphHandler,
  queryCognitionHandler,
  queryWorldSliceHandler,
  queryWorldStateHandler,
  writeWorldEventsHandler,
  worldTableDefineHandler,
  worldTableMutateHandler,
  worldTableQueryHandler,
  worldSimReadHandler,
} from './toolHandlers/worldStateHandlers';
import {
  cardSchemaReadHandler,
  cardSchemaUpdateHandler,
  relationshipGraphApplyHandler,
  relationshipGraphUpdateHandler,
} from './toolHandlers/cardSchemaAndGraphHandlers';
import {
  feedbackLedgerReadHandler,
  feedbackLedgerWriteHandler,
} from './toolHandlers/feedbackLedgerHandlers';
import { wikiReadHandler, wikiSearchHandler } from './toolHandlers/wikiHandlers';
import { webSearchHandler } from './toolHandlers/searchHandlers';
import { renderPageHandler, webFetchHandler } from './toolHandlers/fetchHandlers';
import { createParseDocumentHandler } from './toolHandlers/parseDocumentHandlers';
import { parseNativeInboxDocumentFromMain } from '../runtime/piDurable/nativeInboxDocumentParser';
import { analyzeImageHandler } from './toolHandlers/analyzeImageHandlers';
import { promoteResearchCacheHandler } from './toolHandlers/researchCacheHandlers';
import { saveCraftDocHandler } from './toolHandlers/craftCurationHandlers';
import { assetCardsUpdateHandler } from './toolHandlers/assetCardsHandlers';
import { settingMdUpdateHandler } from './toolHandlers/settingMdHandlers';
import { requestStyleInputHandler } from './toolHandlers/styleInputHandlers';
import { storySyncApplyHandler } from './toolHandlers/storySyncHandlers';
import { storyDecisionsUpdateHandler } from './toolHandlers/storyDecisionHandlers';
import { growthCurveUpdateHandler, pacingCurveUpdateHandler } from './toolHandlers/curveHandlers';
import { episodeOutlinesUpdateHandler } from './toolHandlers/episodeOutlinesHandlers';
import { creativeBriefUpdateHandler } from './toolHandlers/creativeBriefHandlers';
import { creativePreferencesUpdateHandler } from './toolHandlers/creativePreferencesHandlers';
import { authorProfileUpdateHandler } from './toolHandlers/authorProfileHandlers';
import {
  configureWritingStyleAndRulesHandler,
  reviewEpisodeBatchHandler,
  runAuditRescueHandler,
} from './toolHandlers/writingRulesAndBatchHandlers';
import {
  deepInquiryApplyHandler,
  deepInquiryControlHandler,
  deepInquiryDecideHandler,
  deepInquiryPlanChangeHandler,
  deepInquiryReadHandler,
  deepInquiryStartHandler,
  deepInquirySteerHandler,
  handleDeepInquiryDiscardBranch,
  handleDeepInquiryMerge,
} from './toolHandlers/deepInquiryHandlers';
import {
  safeEntityRenameHandler,
  drawVariantsHandler,
} from './toolHandlers/cocreationToolHandlers';
import { studioPromptEditHandler } from './toolHandlers/studioPromptEditHandlers';
import { screenwritingBlueprintCommitHandler } from './toolHandlers/screenwritingBlueprintHandlers';
import {
  handleRecordAuthorOpinionTool,
  queryHindsightSummaryForReadFacade,
} from './toolHandlers/hindsightToolHandlers';
import { isShowcaseSandboxReadonlyError } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { effectApplied } from './toolHandlers/effectEvidence';
import { wrapToolExecutionWithCocreationHooks } from '../runtime/cocreationRuntimeHooks';
import {
  resolveShadowWorkspaceContext,
  type ShadowWorkspaceRegistration,
} from '@closure/creative-domains/runtime/deepInquiry/branchShadowWorkspace';
import {
  applyShadowPatchResponse,
  assertShadowWriteFileAllowed,
  buildShadowReadContext,
  executeShadowInterceptedTool,
  isShadowPayloadDualTrackBlocked,
  verifyShadowContextForProject,
} from './shadowToolExecution';
import {
  getActiveShadowBridgeContext,
  resolveShadowReadOnlyProjectDir,
} from './shadowUnifiedReadBridge';

export type { ToolExecuteResponse, ToolHandlerContext, ToolHandler } from './toolHandlers/types';
import type { ToolHandler, ToolHandlerContext, ToolExecuteResponse } from './toolHandlers/types';
import { ATLAS_READ_TOOL_IDS } from '@closure/desktop-agent';
import { handleAtlasAgentRead } from '../atlas/agentConsumer';
import {
  captureAtlasAgentEditParent,
  handleAtlasAgentEdit,
  readAtlasAgentEditResult,
} from '../atlas/agentEdit';

const logger = getLogger();
const AUTHORITATIVE_ALLOW_ADULT_SYMBOL = Symbol.for('closure.authoritativeAllowAdult');

// ─── Types ───

export interface ToolExecuteRequest {
  toolId: string;
  params: Record<string, unknown>;
  projectDir: string;
  sessionId: string;
  abort: AbortSignal;
  requestId?: string;
  nativeTurnReference?: NativeTurnReference;
  /**
   * 2026-10-22 read-context：write_chapter 消费点冻结的请求局部阅读上下文（agent 缝透传）。
   * 边界 safeParse 复核（nativeReadContextSchema）——坏形态丢弃 + warn，绝不信任 IPC 输入直接进检索闸。
   */
  readContext?: import('@closure/shared-contracts').NativeReadContext;
  /**
   * Wave 20B: Verified shadow branch workspace registration for DeepInquiry branch writers.
   * NEVER trusted blindly — `handleToolExecuteInner` re-verifies against `resolveShadowWorkspaceContext(projectDir)`.
   */
  shadowContext?: ShadowWorkspaceRegistration;
}

// ─── Registry ───

const handlers = new Map<string, ToolHandler>();
browserResearchHost.register(handlers);

function register(toolId: string, handler: ToolHandler) {
  handlers.set(toolId, handler);
}

register('workbench_read_discussion', workbenchReadDiscussionHandler);
register('workbench_read', workbenchReadHandler);
register('workbench_request_execution', workbenchRequestExecutionHandler);
register('workbench_write_draft', workbenchWriteDraftHandler);
register('workbench_read_draft', workbenchReadDraftHandler);
register('workbench_discover_drafts', workbenchDiscoverDraftsHandler);
for (const id of ATLAS_READ_TOOL_IDS) register(id, (ctx) => handleAtlasAgentRead(id, ctx));
register('atlas_edit', (ctx) =>
  hasCurrentRootAtlasStep(ctx) ? handleAtlasAgentOperation(ctx) : handleAtlasAgentEdit(ctx),
);
register('atlas_operation', handleAtlasAgentOperation);

// File operations
register('read_file', readFileHandler);
register('write_file', writeFileHandler);
register('list_files', listFilesHandler);
register('search', searchHandler);
// Internal read-only handlers for unified facades (recall_story(chapter_archive) / inspect_world(world_sim));
// never exposed as standalone top-level LLM tools.
register('chapter_archive_read', chapterArchiveReadHandler);
register('material_library_read', materialLibraryReadHandler);
register('world_sim_read', worldSimReadHandler);
register('project_structured_read', projectStructuredReadHandler);
register('session_history_read', sessionHistoryReadHandler);
register('craft_catalog_read', craftCatalogReadHandler);
register('craft_doc_read', craftDocReadHandler);

// Chapter
register('chapter_list', chapterListHandler);
register('chapter_read', chapterReadHandler);
register('chapter_write', chapterWriteHandler);
register('rewrite_passage', rewritePassageHandler);

// Outline
register('outline_read', outlineReadHandler);
register('outline_update', outlineUpdateHandler);

// Scene-graph (Story 1.3: multi-line narrative structure)
register('scene_graph_read', sceneGraphReadHandler);
register('scene_graph_update', sceneGraphUpdateHandler);

// Overview
register('overview_update', overviewUpdateHandler);

// Story 2.5 GenreContract 创建期「定承诺」
register('genre_contract_update', genreContractUpdateHandler);
// Story 2.6：创作决策 ADR 登记（register/supersede/drop）。缺省产 field_patch envelope 人审；
// autoApply=true 直落 novel.story_decisions（applyFieldPatches story_decisions 分支单写路径）。
register('story_decisions_update', storyDecisionsUpdateHandler);

// Image (Wave 9B: compliant deterministic read-only assessment + author-approval proposal;
// legacy direct generate_image/edit_image shims refuse silently-billed disk bypasses)
register('assess_visual_opportunities', assessVisualOpportunitiesHandler);
register('propose_visual_generation', proposeVisualGenerationHandler);
register('generate_image', generateImageHandler);
register('edit_image', editImageHandler);

// Git
register('git_status', gitStatusHandler);
register('git_log', gitLogHandler);
register('git_commit', gitCommitHandler);
register('git_diff', gitDiffHandler);

// Project / Memory / Skill
register('project_meta', projectMetaHandler);
register('memory_query', memoryQueryHandler);
register('memory_update', memoryUpdateHandler);
register('skill', skillHandler);

// Story 3.4（R1/C-A2）：涟漪消费端 leader tool——读 field_metadata.stale 候选集。
register('list_stale_fields', listStaleFieldsHandler);

// Story 3.4 Phase 4.2：涟漪消费端 leader tool——clearStale dismiss 通路。
// 作者 dismiss 涟漪报告时 leader 调此工具清对应字段 stale 标记（落盘 stale:false）。
// mirror list_stale_fields 注册模式（unified toolExecution channel）。
register('dismiss_stale_fields', dismissStaleFieldsHandler);

// Closure KB - hybrid retrieval (ADR-3 / VS1 R5). Reuses the unified channel;
// no dedicated IPC/preload surface (see closureHandlers.ts header comment).
register('query_story', queryStoryHandler);

// Story 6.4 D2：relation 图遍历召回臂（mirror query_story，通用工具）。图遍历召回结构关联条目
// （补 query_story 语义盲区）。unified toolExecution channel, no dedicated IPC/preload（mirror query_story）。
register('query_relations', queryRelationsHandler);

// Craft KB - global craft reference library hybrid retrieval (ADR-3 / Story 2.1).
// Mirrors query_story: unified toolExecution channel, no dedicated IPC/preload.
// Global scope - the handler does NOT resolve a projectId from projectDir.
register('query_craft', queryCraftHandler);
register('craft_terms_read', craftTermsReadHandler);
register('decon_canon_read', deconCanonReadHandler);

// Story 8.7 S6（R3/R1，design §4.1）：扫描层统一目录 + 出场账三只读工具（mirror query_story
// 经 unified toolExecution channel；projectId 从 projectDir 解析 5 位 registry id）。
// - catalog_entries：实体目录薄行分页（先过滤后翻页 + 显式 total 绝不静默截断 + mention 聚合）。
// - get_entry：单条目下钻全文（三级变焦的全文级；catalogHandlers）。
// - query_mentions：出场账双向查询（ledger / gap_stats 间隔统计视图——buildAppearanceGapStats
//   单源纯函数，handler 取数组装）。全 read 工具（classifyTool 默认 read，零 toolPolicy 登记——
//   mirror query_world_state 读工具零登记先例；无 envelope 无 B01 面）。读路径零持久化副作用。
register('query_app_help', queryAppHelpHandler);
register('catalog_entries', catalogEntriesHandler);
register('get_entry', getEntryHandler);
register('query_mentions', queryMentionsHandler);

// Story 6.6 world-state derived index (ADR-14 / ADR-3). Mirrors query_story via
// the unified toolExecution channel. projectId derived from projectDir in each
// handler (5-digit registry id). Read tools (query_*/find_*) + write tools
// (write_world_events=derived / amend_world_state=amendment).
register('query_world_state', queryWorldStateHandler);
register('query_world_slice', queryWorldSliceHandler);
register('find_world_refs', findWorldRefsHandler);
register('write_world_events', writeWorldEventsHandler);
register('amend_world_state', amendWorldStateHandler);

// Story 6.1 CognitionGraph query (ADR-3 / ADR-14 / conclusions §3.6). Per-character
// `knows_at_time_t` derived view — consumes 6.6 cognitive-axis patches via
// listWorldPatches + getCognitionAtTime/compileCognitionForScene (NO new closure_*
// table; reduce reused, not rewritten). Mirror query_world_* via unified channel.
register('query_cognition', queryCognitionHandler);
register('query_cognition_graph', queryCognitionGraphHandler);

// Story 8.1 checkpoint-backed snapshot + ChapterStateSummary（design §2/§3，百万字长程有界化）。
// build_world_snapshot：state 投影 checkpoint-backed（brief #6 ats 批量 / Reader-Audit at 单点）
// + cognition/presence shell 侧投影（免全集 IPC）；query_chapter_summary：读物化摘要（收窄 + cap 50）；
// materialize_chapter_summary：物化一章六字段摘要 + 机会式 checkpoint（链上 chapter-summary-node 触发，
// Step 4）。Mirror query_world_* via unified toolExecution channel（无专用 IPC/preload 面）。
register('build_world_snapshot', buildWorldSnapshotHandler);
register('query_chapter_summary', queryChapterSummaryHandler);
register('materialize_chapter_summary', materializeChapterSummaryHandler);

// Story 8.7 S8（design §2.2/§2.3）：mention 共现账链内写工具（mirror materialize_chapter_summary 定位
// ——链段节点经 registry 直调触发，非 LLM 主动调用面；projectId 从 projectDir 解析）。
// - record_episode_mentions：mention-ledger-node 每章调用——四通道汇账（申报/在场/粗筛/计划）+
//   synopsis 回填（组装核心 db/mentionLedgerMaterialize）。
// - degrade_episode_mentions：链内 targeted-revision 落盘后降档（保守档 + synopsis 标 stale，幂等）。
register('record_episode_mentions', recordEpisodeMentionsHandler);
register('degrade_episode_mentions', degradeEpisodeMentionsHandler);

// Story 6.1 InfoReleaseMap (ADR-3 / ADR-14 / conclusions §3.1). Author-intent
// target-track creative field (per-scene reveal/withhold/dramaticIrony plan).
// Mirror scene_graph_read / scene_graph_update: read returns curated field;
// update is a BOUNDED action enum projected via applyInfoReleaseActions →
// field_patch envelope (action:'set') for UI patch-review → fieldSyncBridge.
register('info_release_map_read', infoReleaseMapReadHandler);
register('info_release_map_update', infoReleaseMapUpdateHandler);

// Story 5.2 EmotionCurve (ADR-3 / conclusions §3.1 目标轨). Creative field
// (project.yaml emotion_curve) target-track emotion arc, Director per-scene 前向产生.
// Mirror info_release_map_*: read returns points (filterable by sceneId), update is a
// BOUNDED action enum (add_point/update_point/remove_point) projected via applyEmotionCurveActions
// → autoApply dual-mode (Director auto-author direct persist / field_patch envelope for UI patch-review).
register('emotion_curve_read', emotionCurveReadHandler);
register('emotion_curve_update', emotionCurveUpdateHandler);

// Story 6.5 Promise ledger (ADR-3 / ADR-14 / design §5 方案 C). Creative field
// (project.yaml promise_registry) spanning both tracks (debt + planned beats
// target-track / factual beats actual-track). Mirror info_release_map_*: read
// returns curated field (optional sceneId/episodeId filter on beats); update is
// a BOUNDED action enum (add_promise/add_beat/update_beat/remove_promise/
// remove_beat) projected via applyPromiseActions → field_patch envelope
// (action:'set') for UI patch-review → fieldSyncBridge. Emergence registration
// (promise-emergence-node) + Reader-Audit landing check wire up in Phase D.
register('query_promise', queryPromiseHandler);
register('promise_ledger_update', promiseLedgerUpdateHandler);

// Story 8.2 arc ledger（长程连贯 audit，design §2/§5）。arc_registry creative field（写手 LLM 写时
// 声明的弧节拍 advance/close，mirror promise_registry 归属——非 closure_* 派生表）+ closure_arc_summary
// DERIVED 弧审快照。Mirror promise_ledger_update：query_arc 读 beats（episodeId/arcRef 收窄 + 最近窗
// cap 200）；arc_ledger_update bounded action（add_beat，同 episodeId+arcRef+action 幂等覆盖）经
// applyArcLedgerActions 投影 → autoApply 双档（emergence 直落 / field_patch envelope 人审）；
// query_arc_summary 读物化弧审（每弧最新，project registry id 解析 mirror query_chapter_summary）。
// agent 侧 builtin（remoteToolProxy 三件）+ toolPolicy / agentDiffSlice WRITE_TOOLS 登记归 Step 3
// （B01 三处同步 checklist——本文件是第 1 处）。
register('query_arc', queryArcHandler);
register('arc_ledger_update', arcLedgerUpdateHandler);
register('query_arc_summary', queryArcSummaryHandler);
// record_arc_audit：arc-audit-agent 产物（ArcAuditResult）upsert closure_arc_summary DERIVED 表（关口
// 大审/停滞专注审收尾，write_chapter post-settle 程序化调用非 LLM 直接调——autoApply 语义，无人审：
// DERIVED 快照可 drop 重跑重建，mirror materialize_chapter_summary 链内写工具定位，不进 toolPolicy 门）。
register('record_arc_audit', recordArcAuditHandler);

// Story 7.4 cross-chapter feedback ledger (ADR-3 / design §2.2). Independent
// persistence layer (NOT project.yaml) relaying chain artifacts across chapter
// boundaries: feedback-ledger-node writes review.latest/emotion_verify_result/
// completeness_verify_result at chain tail; write_chapter chain-start reads the
// previous chapter's entries to fill Director feedback vars. Mirror query_world_*
// via unified toolExecution channel. projectId derived from projectDir (5-digit
// registry id). Enhancement layer — write/read failures never break the chain
// (mirror 6.6 world-state enhancement philosophy).
register('feedback_ledger_write', feedbackLedgerWriteHandler);
register('feedback_ledger_read', feedbackLedgerReadHandler);

// Story 3.6 WP3（R1 / design D8）：wiki 研究 read 工具——站点注册表（moegirl-cn 官方
// opensearch 前缀 + moegirl-uk 镜像 list=search 全文）双站搜索合并去重 + wikitext 读取
// （官方 rest.php 优先 → 镜像 api.php parse 降级 + 轻清洗 + 16K cap + provenance/license）。
// Mirror query_craft via unified toolExecution channel（无专用 IPC/preload 面）；网络全在
// shell 侧（netFetch 吃系统代理 + EngineGate per-host 节流），agent 侧纯 remoteToolProxy。
register('wiki_search', wikiSearchHandler);
register('wiki_read', wikiReadHandler);

// Story 3.6 WP4（R2 / design D9）：web_search 引擎链——零 key 默认链（localhost SearXNG
// 启动探测命中时插队 → cn.bing.com HTML → 百度 HTML（BAIDUID 引导加固）→ DDG html POST）
// 自动回退 + 可配升级层（SearXNG URLs / Tavily / 博查 / AnySearch，engineOrder 排序）。
// HTML adapter 选择器移植 openserp / SearXNG / ddgs 蓝本（调研 anysearch-and-serp-libs-survey）。
// 链执行器（searchChain）逐引擎 EngineGate 节流 + TTL 缓存 + 首命中返回 + 全败 graceful 汇总。
// Mirror wiki_* via unified toolExecution channel（无专用 IPC/preload 面）；classifyTool 默认
// 'read'（纯查询）。never-throws（R8）。
register('web_search', webSearchHandler);

// Story 3.6 WP5（R3/R12 / design D10）：web_fetch + render_page 研究 read 工具。
// web_fetch：SSRF 守卫（netGuard assertPublicHttpUrl，file://+私网/环回拦，allowlist=
// 已配 SearXNG + docParser 端点 hosts）→ netFetch → content-type
// dispatch（HTML→turndown MD 去脚本/样式/导航 / 文本·Markdown·JSON·XML 原文 / PDF→提示
// parse_document / 图片→提示 analyze_image / 其他→不支持提示）+ maxChars cap + 来源/检索
// 日期；重定向后 response.url 逐跳复验守卫（netGuard caller-duty 契约）。never-throws。
// render_page：隐藏 sandbox BrowserWindow 渲染态捕获（research/renderCapture.ts）——
// textContent 全文（折叠块 display:none 内容也全拿，D10 调研定论）+ 分段滚动截图
// （存 <project>/.orison/research-media/，>50 自动清最旧）；锁导航/禁下载/权限全拒。
// 视觉分析由 leader 组合 analyze_image（工具正交）。Mirror wiki_* via unified
// toolExecution channel（无专用 IPC/preload 面）；classifyTool 默认 'read'（纯查询）。
register('web_fetch', webFetchHandler);
register('render_page', renderPageHandler);

// Story 3.6 WP6（R10 / design D11）：parse_document 研究 read 工具——本地文档解析
// （PDF/DOCX/TXT/MD → Markdown）。端点优先：docParser sidecar（research/docParserConfig.ts，
// `doc-parser.yaml`）已配且 /health 探活 ok 时，PDF 先走薄协议双 adapter
// （research/docParserAdapters.ts：mineru /file_parse multipart backend=pipeline 取
// md_content / docling /v1/convert/source 取 document.md.content / custom /parse 简协议）；
// 失败/未配/探活失败降级内置（research/docParsing.ts：pdfjs 文本层 + 扫描件检测 +
// mammoth docx 本地优先 + txt/md 直读），端点失败记 note。扫描件（平均 <50 字符/页）
// 返回视觉路径提示（analyze_image 或配置端点）。filePath 项目内相对路径 +
// assertWithinProject 防任意文件读取（mirror imageHandlers）。EPUB 砍掉
// （implement.md 最后实现可砍）。never-throws（R8）；classifyTool 默认 'read'。
register(
  'parse_document',
  createParseDocumentHandler({ parseMineruPdf: parseNativeInboxDocumentFromMain }),
);

// Story 3.6 WP7（R11 / design D5）：analyze_image 研究 read 工具——单图视觉分析。
// imagePath（项目内相对路径，assertWithinProject 防任意文件读取，mirror parse_document）
// 或 imageUrl（SSRF 守卫 + netFetch 二进制下载 10MB cap + 重定向逐跳复验，mirror web_fetch）
// 二选一 → runVisionAnalysis（WP1 vision seam 三层分派内核）：visionModel 已配 → 直接视觉
// 分析返回文本；未配 → manual 导出协议（图存 <project>/.orison/research-media/ + 复制剪贴板
// + suggestedPrompt——leader 按 DEFAULT_CLOSURE_PROMPT Research 段转告协议原样转给用户手动
// 分析，结果贴回对话续跑；绝不编造图片内容）。declared mimeType 按扩展名/Content-Type，
// 内核魔数嗅探纠正（D3 字节严格匹配）。never-throws（R8）；classifyTool 默认 'read'。
register('analyze_image', analyzeImageHandler);
// Wave 6B（方案 C）：项目级考据缓存池转正至 materials/online/ + 自动入库索引
register('promote_research_cache', promoteResearchCacheHandler);

// Story 3.6 WP9（R5/R6 / design D13）：策展两工具——研究产出双向落地。
// save_craft_doc：leader/researcher 研究后策展入**全局** craft KB（~/.orison/craft-kb/research/
// <slug>.md，frontmatter id/craft_type/tags/source(+source_note)）→ 直接 reindexCraftDoc →
// query_craft 即刻可检回。严格白名单 slug（防 ../ 逃逸）+ 冲突 -2 后缀不覆盖 + never-throws。
// classifyTool='write'（toolPolicy WRITE_TOOLS——全局用户库写入是显式写动作，readonly/suggest
// 不可用，mirror write_file）。全局库无项目内约束（handleToolExecute 的 assertSafePath 校验的是
// projectDir），路径安全在 handler 内（白名单 slug + isSafePath(craft-kb 根) belt 检查）。
register('save_craft_doc', saveCraftDocHandler);

// asset_cards_update：设定卡策展——bounded action（add_card/update_card/remove_card，2.4 的 8 类
// typed 卡 schema）投影到现 asset_cards（保留既有卡）→ field_patch envelope（field:'asset_cards'，
// action:'set'）→ PatchReviewPanel 人审 → fieldSyncBridge 落盘 + assetCardsWatcher reindex →
// query_story 检回（落地公理闭环 AC4）。add 重复 id 友好报错；update 浅合并保 customFields(details)；
// remove 不存在 id 幂等跳过。classifyTool='diff'（toolPolicy DIFF_TOOLS，mirror scene_graph_update）。
register('asset_cards_update', assetCardsUpdateHandler);

// Story 2.2 WP-B（design §3）：setting_md_update——长文设定文档（settings/*.md）bounded span 编辑。
// create_file/replace_span/insert_after/remove_span/update_meta 复用 E7 锚原语（locateSelection/splice，
// shared-contracts passage-splice.ts，零新定位代码）。缺省（suggest 档）不写盘——产专用 setting_md_patch
// envelope（before/after + actions）→ UI 专用词级 diff 卡 → accept 走 closure:accept-setting-md 重放落盘；
// autoApply=true（auto 档 KD1）→ withProjectLock + 落盘 + 直接 reindexSettingMd（entry_id namespace
// ${projectId}:${settingId} 由 indexer 内部解析）。classifyTool='diff'（toolPolicy DIFF_TOOLS）。
register('setting_md_update', settingMdUpdateHandler);

// Story 2.2 WP-E（design §5.5.2）：story_sync_apply——正文→设定反哺 applier（write_chapter route 终态
// 调用，非 leader 日常工具，mirror write_world_events 链内写工具模式）。story-sync patches 经机械门
// （白名单/merge-only/promise_registry 拒/cap 8/版本锁）+ 投影（asset_cards → update_card/add_card bounded
// action 浅合并 + schema 再校验；其他 field → 对象 merge + per-field schema 校验）后双档落盘：
// autoApply=true（auto 档 + accept_as_truth 语义背书）→ withProjectLock + onFieldEdited(source:'agent',
// reason=章节出处) 直落（mirror emotionCurveHandlers autoApply）；缺省 → 产 per-field field_patch envelope
// （FULL 投影数据 action:'set'——PatchReview accept 经 syncField REPLACE 落盘，fragment envelope 会毁数据）
// → write_chapter metadata.storySyncPatches → UI PatchReview 人审。asset_cards 落盘后 assetCardsWatcher
// 自动 reindex（query_story 检回）。classifyTool='diff'（toolPolicy DIFF_TOOLS）。
register('story_sync_apply', storySyncApplyHandler);

// Story 8.5/8.6: 角色弧/集纲与冷启动引导写工具（diff 语义，B01 三处同步第 1 处）。
register('growth_curve_read', growthCurveReadHandler);
register('growth_curve_update', growthCurveUpdateHandler);
register('pacing_curve_read', pacingCurveReadHandler);
register('pacing_curve_update', pacingCurveUpdateHandler);
register('episode_outlines_update', episodeOutlinesUpdateHandler);
register('creative_brief_update', creativeBriefUpdateHandler);
register('creative_preferences_update', creativePreferencesUpdateHandler);
register('author_profile_update', authorProfileUpdateHandler);

// 风格卡片 MVP（08-28 C 路）：request_style_input——leader 请作者提供文风参考片段。
// 纯 UI 请求（notifyUI 轻事件 → renderer 弹风格片段对话框），读类零写，无 B01 面。
register('request_style_input', requestStyleInputHandler);

// Wave 2E：文风规则配置（含全年龄 <-> R18 跨档二次确认硬门禁 + 全局预设库）、
// 动笔前连排细纲批量体检、过审急救保福利微创转译。
register('configure_writing_style_and_rules', configureWritingStyleAndRulesHandler);
register('review_episode_batch', reviewEpisodeBatchHandler);
register('run_audit_rescue', runAuditRescueHandler);

// Wave 6 Macro-Block 6B Part 1 (Plan B) + Wave 18B: DeepInquiry v2 Leader dialogue & live command tools.
register('deep_inquiry_start', deepInquiryStartHandler);
register('deep_inquiry_read', deepInquiryReadHandler);
register('deep_inquiry_apply', deepInquiryApplyHandler);
register('deep_inquiry_steer', deepInquirySteerHandler);
register('deep_inquiry_plan_change', deepInquiryPlanChangeHandler);
register('deep_inquiry_decide', deepInquiryDecideHandler);
register('deep_inquiry_control', deepInquiryControlHandler);
register('deep_inquiry_merge', handleDeepInquiryMerge);
register('deep_inquiry_discard_branch', handleDeepInquiryDiscardBranch);

// Wave 7 Batch 2: World Custom System Tables, Card Schema & Relationship Graph, Git Timeline & SafeDelete.
// Destructive proposal tools (`propose_git_restore`, `propose_safe_delete`, `propose_chapter_rollback`)
// are strictly read-only author-confirmation proposal emitters and MUST NEVER enter mutating autoApply sets.
register('world_table_define', worldTableDefineHandler);
register('world_table_mutate', worldTableMutateHandler);
register('query_world_tables', worldTableQueryHandler);
register('card_schema_read', cardSchemaReadHandler);
register('card_schema_update', cardSchemaUpdateHandler);
register('relationship_graph_update', relationshipGraphUpdateHandler);
register('relationship_graph_apply', relationshipGraphApplyHandler);
register('sync_chapter_state', async (ctx) => {
  const { executeSyncChapterStateForTool } = await import('./closureChainIpc');
  const { getAgentRuntime } = await import('./agentIpc/runLeaseRegistry');
  const chapterId =
    typeof ctx.params.chapterId === 'string' && ctx.params.chapterId.trim()
      ? ctx.params.chapterId.trim()
      : undefined;
  const episodeId =
    typeof ctx.params.episodeId === 'string' && ctx.params.episodeId.trim()
      ? ctx.params.episodeId.trim()
      : undefined;
  const autoApply = ctx.params.autoApply === true;
  let permissionMode: import('@closure/desktop-agent').SessionPermissionMode | undefined;
  try {
    permissionMode = getAgentRuntime().getSession(ctx.sessionId, ctx.projectDir)?.permissionMode;
  } catch {
    permissionMode = undefined;
  }
  const res = await executeSyncChapterStateForTool({
    projectPath: ctx.projectDir,
    sessionId: ctx.sessionId,
    ...(chapterId ? { chapterId } : {}),
    ...(episodeId ? { episodeId } : {}),
    autoApply,
    ...(permissionMode ? { permissionMode } : {}),
    signal: ctx.abort,
  });
  if (!res.ok) {
    return {
      title: `sync_chapter_state${res.chapterId ? `: ${res.chapterId}` : ''}`,
      output: res.reason ?? '章节状态同步未完成，请核对章节 ID 或稍后重试。',
      metadata: {
        ok: false,
        isError: true,
        ...(res.chapterId ? { chapterId: res.chapterId } : {}),
        ...(res.episodeId ? { episodeId: res.episodeId } : {}),
        ...(res.staleChapters ? { staleChapters: res.staleChapters } : {}),
        ...(res.result ? { result: res.result } : {}),
      },
    };
  }
  const stats = res.result?.stats;
  const summaryParts: string[] = [
    `已完成章节 ${res.chapterId} 的衍生状态同步，并清除该章的过期待同步标记。`,
  ];
  if (stats) {
    summaryParts.push(
      `统计：世界写入 ${stats.worldWrites} 条（补丁 ${stats.worldPatches}）、伏笔动作 ${stats.promiseActions}、弧节拍 ${stats.arcBeats}、时间漂移告警 ${stats.driftWarnings}。`,
    );
  }
  if (res.result?.storySyncDraft) {
    summaryParts.push('同步同时产出了设定反哺草稿，已呈交作者审阅。');
  }
  return {
    title: `sync_chapter_state: ${res.chapterId}`,
    output: summaryParts.join('\n'),
    metadata: {
      ok: true,
      chapterId: res.chapterId,
      ...(res.episodeId ? { episodeId: res.episodeId } : {}),
      staleCleared: true,
      ...(res.result ? { result: res.result } : {}),
    },
    ...effectApplied('sync_chapter_state'),
  };
});
register('review_existing_chapter', async (ctx) => {
  const { reviewExistingChapterForProject } = await import('./closureChainIpc');
  const rawChId = typeof ctx.params.chapterId === 'string' ? ctx.params.chapterId : '';
  const chapterId = rawChId.trim().replace(/\.md$/i, '');
  const invalidCh = /[\\/]|\.\.|[:\x00-\x1f\x7f]|[. ]$/;
  if (!chapterId || chapterId === '.' || invalidCh.test(rawChId) || invalidCh.test(chapterId)) {
    return {
      title: 'review_existing_chapter',
      output: '请提供有效的 chapterId（例如 ch-0001）后再执行独立重审。',
      metadata: { ok: false, isError: true, reason: 'invalid-chapter-id' },
    };
  }
  const episodeId = typeof ctx.params.episodeId === 'string' ? ctx.params.episodeId.trim() : '';
  const rs = ctx.params.revisionScope;
  const revisionScope = rs === 'whole_chapter_reshape' || rs === 'surgical' ? rs : undefined;
  const res = await reviewExistingChapterForProject({
    projectPath: ctx.projectDir,
    sessionId: ctx.sessionId,
    chapterId,
    ...(episodeId ? { episodeId } : {}),
    ...(revisionScope ? { revisionScope } : {}),
    ...(ctx.readContext ? { readContext: ctx.readContext } : {}),
    signal: ctx.abort,
  });
  return {
    title: `review_existing_chapter: ${chapterId}`,
    output: res.output,
    metadata: {
      ok: res.ok,
      ...(!res.ok ? { isError: true, error: res.error } : {}),
      chapterId: res.chapterId,
      ...(res.episodeId ? { episodeId: res.episodeId } : {}),
      ...(res.lintSummary ? { lintSummary: res.lintSummary } : {}),
      complianceRedlines: res.complianceRedlines,
      recommendAuditRescue: res.recommendAuditRescue,
      ...(res.revisionScope ? { revisionScope: res.revisionScope } : {}),
      ...(res.consumedEphemeralNote ? { consumedEphemeralNote: true } : {}),
      ...(res.recommendAuditRescue ? { suggestedTool: 'run_audit_rescue' } : {}),
      ...(res.readerAuditText ? { readerAuditText: res.readerAuditText } : {}),
      ...(res.readerAuditDegraded
        ? {
            readerAuditDegraded: true,
            ...(res.readerAuditError ? { readerAuditError: res.readerAuditError } : {}),
          }
        : {}),
    },
  };
});
register('git_create_checkpoint', gitCreateCheckpointHandler);
register('propose_git_restore', proposeGitRestoreHandler);
register('delete_impact_preview', deleteImpactPreviewHandler);
register('propose_safe_delete', proposeSafeDeleteHandler);
register('propose_chapter_rollback', proposeChapterRollbackHandler);
register('safe_entity_rename', safeEntityRenameHandler);
register('draw_variants', drawVariantsHandler);
register('studio_prompt_edit', studioPromptEditHandler);
register('screenwriting_blueprint_commit', async (ctx) => {
  const res = await screenwritingBlueprintCommitHandler(ctx);
  const meta = res.metadata;
  const didMutate =
    meta?.ok === true &&
    (meta.projectSaved === true ||
      meta.writingRulesUpdated === true ||
      (Array.isArray(meta.retainedPreferences) && meta.retainedPreferences.length > 0));
  return didMutate ? { ...res, ...effectApplied('screenwriting_blueprint_commit') } : res;
});
function normalizeProjectDirForSessionMatch(dir: string): string {
  const resolved = path.resolve(dir);
  const canonical = existsSync(resolved) ? realpathSync.native(resolved) : resolved;
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/**
 * Wave 19B-2 Finding #6(a): Fail-Closed session permission resolution for `record_author_opinion`.
 * - Missing session, missing `session.projectPath`, or cross-project mismatch MUST fail-close to `'discussion'`.
 */
export function resolveBoundSessionPermissionMode(
  projectDir: string,
  session:
    | {
        readonly projectPath?: string;
        readonly permissionMode?: 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';
      }
    | null
    | undefined,
): 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto' {
  if (!session || typeof session.projectPath !== 'string' || !session.projectPath.trim()) {
    return 'discussion';
  }
  try {
    if (
      normalizeProjectDirForSessionMatch(session.projectPath) !==
      normalizeProjectDirForSessionMatch(projectDir)
    ) {
      return 'discussion';
    }
  } catch {
    return 'discussion';
  }
  return session.permissionMode ?? 'discussion';
}

register('record_author_opinion', async (ctx) => {
  try {
    let liveSession:
      | {
          readonly projectPath?: string;
          readonly permissionMode?: 'discussion' | 'execution' | 'readonly' | 'suggest' | 'auto';
        }
      | undefined;
    try {
      const { getAgentRuntime } = await import('./agentIpc/runLeaseRegistry');
      liveSession = getAgentRuntime().getSession(ctx.sessionId);
    } catch {
      liveSession = undefined;
    }
    // Fail-Closed (Finding #6a / R1): missing or cross-project session ALWAYS falls back to 'discussion';
    // NEVER copy untrusted ctx.params.chapterId into opinionCtx.chapterId (handleRecordAuthorOpinionTool parses
    // params.chapterId into parsed.chapterId while readContext stays the pure authoritative session context).
    const permissionMode = resolveBoundSessionPermissionMode(ctx.projectDir, liveSession);
    const opinionCtx: Parameters<typeof handleRecordAuthorOpinionTool>[2] & {
      readonly readContext?: NativeReadContext;
    } = {
      permissionMode,
      sessionId: ctx.sessionId,
      ...(ctx.readContext !== undefined ? { readContext: ctx.readContext } : {}),
    };
    const res = handleRecordAuthorOpinionTool(ctx.projectDir, ctx.params, opinionCtx);
    return {
      title: 'record_author_opinion',
      output: res.receiptPill.summary,
      metadata: { ...res },
      ...effectApplied('record_author_opinion'),
    };
  } catch (err) {
    if (isShowcaseSandboxReadonlyError(err)) {
      return {
        title: 'record_author_opinion',
        output: '00000 示范书处于只读沙盒模式，禁止记录或修改作者偏好。',
        isError: true,
        metadata: { ok: false, reason: 'showcase-sandbox-readonly' },
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const reason =
      err &&
      typeof err === 'object' &&
      'code' in err &&
      typeof (err as { code?: unknown }).code === 'string'
        ? String((err as { code: string }).code)
        : err instanceof Error
          ? err.name
          : 'record-author-opinion-error';
    return {
      title: 'record_author_opinion',
      output: `记录作者偏好失败：${msg}`,
      isError: true,
      metadata: { ok: false, reason, error: msg },
    };
  }
});

// Internal-only read helper used by unified-retrieval (`inspect_world(writing_rules)` / `recall_story(memory)`)
// and Leader `sessionStateNote` — deliberately excluded from public `handlers` / `listRegisteredTools()`.
const hindsightReadSummaryHandler: ToolHandler = async (ctx) => {
  const query =
    typeof ctx.params.query === 'string' && ctx.params.query.trim()
      ? ctx.params.query.trim()
      : undefined;
  const chapterId =
    typeof ctx.params.chapterId === 'string' && ctx.params.chapterId.trim()
      ? ctx.params.chapterId.trim()
      : undefined;
  const maxChars =
    typeof ctx.params.maxChars === 'number' && Number.isFinite(ctx.params.maxChars)
      ? Math.max(200, Math.min(8000, Math.floor(ctx.params.maxChars)))
      : undefined;
  const rawDomain = ctx.params.domain;
  const domain =
    typeof rawDomain === 'string' && rawDomain.trim()
      ? (rawDomain.trim() as Parameters<typeof queryHindsightSummaryForReadFacade>[1]['domain'])
      : Array.isArray(rawDomain)
        ? (rawDomain.filter(
            (v): v is string => typeof v === 'string' && v.trim().length > 0,
          ) as Parameters<typeof queryHindsightSummaryForReadFacade>[1]['domain'])
        : undefined;
  const shadowReg = resolveShadowWorkspaceContext(ctx.projectDir);
  const { trackScope } = resolveSessionTrackScope(ctx.projectDir, ctx.sessionId);
  const allowFor = (targetChapterId?: string) =>
    resolveProjectEffectiveRatingTrack(ctx.projectDir, {
      readContext: ctx.readContext,
      sessionTrackScope: trackScope,
      ...(targetChapterId ? { targetChapterId } : {}),
    }).allowAdult;
  const allowAdult = shadowReg
    ? doesEffectiveRatingTrackAllowAdult(shadowReg.effectiveRatingTrack)
    : allowFor() && (!chapterId || allowFor(chapterId));
  const facadeOpts: Parameters<typeof queryHindsightSummaryForReadFacade>[1] & {
    readonly readContext?: NativeReadContext;
  } = {
    allowAdult,
    ...(query ? { query } : {}),
    ...(domain ? { domain } : {}),
    ...(chapterId ? { chapterId } : {}),
    ...(maxChars !== undefined ? { maxChars } : {}),
    ...(ctx.readContext !== undefined ? { readContext: ctx.readContext } : {}),
  };
  const summary = await queryHindsightSummaryForReadFacade(ctx.projectDir, facadeOpts);
  let output = summary.compiledBlock.markdown.trim();
  if (!output && summary.selfEvolutionLedger.length > 0) {
    const ledgerLines = summary.selfEvolutionLedger
      .slice(0, 6)
      .map((item) => `- [${item.domain}] ${item.content} (验证×${item.proofCount})`);
    output = `【自我进化经验台账】\n${ledgerLines.join('\n')}`;
  }
  return {
    title: 'hindsight_read_summary',
    output,
    metadata: {
      ok: true,
      hasHindsightData: summary.hasHindsightData,
      sandboxShortCircuited: summary.sandboxShortCircuited,
      effectiveAllowAdult: summary.effectiveAllowAdult,
      directiveCount: summary.directives.length,
      mentalModelCount: summary.mentalModels.length,
      recalledUnitCount: summary.recalledUnits.length,
      selfEvolutionCount: summary.selfEvolutionLedger.length,
    },
  };
};

const WORKBENCH_DERIVED_WRITES = new Set([
  'materialize_chapter_summary',
  'build_world_snapshot',
  'record_arc_audit',
  'feedback_ledger_write',
  'promote_research_cache',
]);
const DIRECT_PARAMS_MUTATING_TOOLS = new Set([
  'write_world_events',
  'atlas_edit',
  'atlas_operation',
  'deep_inquiry_apply',
  'deep_inquiry_merge',
  'deep_inquiry_discard_branch',
  'promote_research_cache',
  'world_table_define',
  'world_table_mutate',
  'card_schema_update',
  'relationship_graph_update',
  'relationship_graph_apply',
  'sync_chapter_state',
  'git_create_checkpoint',
  'safe_entity_rename',
  'draw_variants',
  'studio_prompt_edit',
  'screenwriting_blueprint_commit',
  'record_author_opinion',
  'media_transcribe',
  'video_fetch_evidence',
]);
const NON_MUTATING_PROPOSAL_OR_READ_TOOLS = new Set([
  'propose_git_restore',
  'propose_safe_delete',
  'propose_chapter_rollback',
  'delete_impact_preview',
  'card_schema_read',
  'query_world_tables',
  'chapter_archive_read',
  'material_library_read',
  'world_sim_read',
  'project_structured_read',
  'session_history_read',
  'craft_catalog_read',
  'craft_doc_read',
  'hindsight_read_summary',
  'review_existing_chapter',
  'deep_inquiry_start',
  ...DEEP_INQUIRY_COMMAND_TOOL_IDS,
]);
const NARRATIVE_READ_TOOLS = new Set(
  'query_story query_relations query_world_state query_world_slice query_cognition query_cognition_graph build_world_snapshot query_chapter_summary query_mentions query_promise query_arc query_arc_summary find_world_refs catalog_entries get_entry chapter_archive_read review_existing_chapter review_episode_batch outline_read emotion_curve_read info_release_map_read feedback_ledger_read memory_query growth_curve_read pacing_curve_read'.split(
    ' ',
  ),
);
const CRAFT_BEST_EFFORT_READ_TOOLS = new Set(
  'craft_catalog_read craft_doc_read query_craft craft_terms_read decon_canon_read'.split(' '),
);
const READ_CONTEXT_SOURCE_CHANGED_REASON = 'read-context-unavailable:source-changed';
const READ_CONTEXT_SOURCE_CHANGED_GUIDANCE =
  '项目元数据已更新，当前旧会话的阅读范围已作废；请勿继续并行重试其他读工具，立即调用 ask_author（传 readContextChoices）重新确认阅读范围。';
const READ_CONTEXT_MISSING_GUIDANCE =
  '本次阅读范围尚未确定或依据已变化。请通过作者问题选择目标章、视角与时间后再查证。';
const READ_CONTEXT_COLD_START_NO_CHAPTERS_GUIDANCE =
  '当前项目尚无已写章节（0 章节冷启动筹备态），暂无可检索的章节正文范围，无需为此追问作者选定章节范围；如需查看项目设定、考据参考材料、大纲或写作规则，请直接读取对应静态域。';

function isReadContextSourceChangedError(reason: unknown): boolean {
  const text = reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : '';
  return (
    text === READ_CONTEXT_SOURCE_CHANGED_REASON ||
    text === 'read-context-source-changed' ||
    text.includes('source-changed')
  );
}

// Turn-scoped memo of last qualified narrative read context per session (keyed by session +
// originalRequestId; FIFO-capped at QUALIFIED_READ_CONTEXT_MEMO_LIMIT). Only genuinely qualified
// resolve() results are stored and re-proven via occurrence.assertCurrent() before reuse.
const QUALIFIED_READ_CONTEXT_MEMO_LIMIT = 256;
const qualifiedReadContexts = new Map<
  string,
  { originalRequestId: string; context: NativeReadContext }
>();

// ─── Execution ───

/** Execute a tool by id (single entry point wrapped with W3B co-creation snapshot/steering/journal hooks). */
export async function handleToolExecute(req: ToolExecuteRequest): Promise<ToolExecuteResponse> {
  const bridgeShadow = req.shadowContext === undefined ? getActiveShadowBridgeContext() : undefined;
  const effectiveShadowReq =
    req.shadowContext ??
    (bridgeShadow &&
    foldPathForDenyOrKey(path.resolve(req.projectDir)) ===
      foldPathForDenyOrKey(path.resolve(bridgeShadow.shadowWorkspacePath))
      ? bridgeShadow
      : undefined);
  if (effectiveShadowReq !== undefined) {
    return runWithShadowRatingTrackClamp(effectiveShadowReq.effectiveRatingTrack, () =>
      handleToolExecuteInner({ ...req, shadowContext: effectiveShadowReq }),
    );
  }
  return wrapToolExecutionWithCocreationHooks(req, () => handleToolExecuteInner(req));
}
async function handleToolExecuteInner(req: ToolExecuteRequest): Promise<ToolExecuteResponse> {
  const { toolId, params, projectDir, sessionId, abort } = req;
  await assertNativeEnhancedToolVisible(toolId);

  // Validate project directory is within allowed scope
  assertSafePath(projectDir);

  let verifiedShadowContext: ShadowWorkspaceRegistration | undefined;
  if (req.shadowContext !== undefined) {
    verifiedShadowContext = verifyShadowContextForProject(projectDir, req.shadowContext);
    if (!isToolAllowedInShadowBranch(toolId)) {
      throw new Error(`shadow-tool-forbidden:${toolId}`);
    }
  }

  // Internal programmatic transport is deliberately absent from public capabilities.
  const handler =
    toolId === 'accept_chapter_candidate'
      ? acceptNativeChapterCandidateHandler
      : toolId === 'hindsight_read_summary'
        ? hindsightReadSummaryHandler
        : handlers.get(toolId);
  if (!handler) {
    throw new Error(`Unknown tool: ${toolId}`);
  }

  logger.info({ toolId, sessionId, projectDir }, 'tool:execute');

  throwIfAborted(abort);
  // Only the native original/input/question/answer resolver can qualify a scope.
  // A transported context supplies an expected hash, never authority.
  let readContext: NativeReadContext | undefined = verifiedShadowContext
    ? buildShadowReadContext(verifiedShadowContext)
    : undefined;
  const narrativeRead =
    NARRATIVE_READ_TOOLS.has(toolId) ||
    // Author-plan surface (wiring macro 2026-10-23, root grant message227): plan reads/previews on
    // scene_graph_read and plan commits on scene_graph_update join the same native read-context
    // acquisition/revalidation as the narrative query tools. scene_graph_update remains a mutating
    // tool below — the commit still needs the native workbench write authority path.
    // Raw-read scope macro (2026-10-23): the DEFAULT scene_graph_read projection exposes the whole
    // scene graph (summaries/edges/counts of every episode incl. the future) — it joins the same
    // blanket acquisition/refusal; the handler's default branch then derives the bounded projection.
    // BUG-P1-02: `atlas_capabilities` only queries whether the project has an atlas & tool capabilities;
    // it runs via `bestEffortScopeRead` below so it is never blocked before story-time readContext is bound.
    ((ATLAS_READ_TOOL_IDS as readonly string[]).includes(toolId) &&
      toolId !== 'atlas_capabilities') ||
    toolId === 'scene_graph_read' ||
    (toolId === 'scene_graph_update' && params?.planChange !== undefined);
  const validateReadContext = async () => {
    abort.throwIfAborted();
    if (verifiedShadowContext) {
      verifyShadowContextForProject(projectDir, verifiedShadowContext);
      readContext ??= buildShadowReadContext(verifiedShadowContext);
      return;
    }
    const ref = req.nativeTurnReference;
    if (!ref?.originalRequestId) throw new Error('read-context-original-required');
    // Native operation tools (scene_graph_update planChange commit, chapter_read) execute inside
    // their own live source occurrence. Since the granted exact-live-occurrence host branch
    // (native-ownership release 2026-10-23), the ordinary leg of the host's validateSource routes
    // the occurrence through its own assertCurrent() — the real armed validator scoped by the
    // occurrence's sourceGuard — so a genuine mid-occurrence resolve() replay no longer trips over
    // its own unsettled row. The context itself is resolved LIVE through the real port below: the
    // newest answered selection for this operation wins, and the expected hash (this turn's own
    // memo/request hash) turns a superseded scope into an honest 'source-changed' refusal. Only a
    // genuinely qualified resolve() result is ever stored; a memo alone is never authority.
    const { currentNativeToolOccurrence } = await import(
      '../runtime/piDurable/nativeOperationTool'
    );
    const occurrence = currentNativeToolOccurrence();
    if (occurrence) {
      await occurrence.assertCurrent();
      abort.throwIfAborted();
      const memo = qualifiedReadContexts.get(ref.sessionId ?? sessionId);
      const expected =
        readContext?.contextSha256 ??
        req.readContext?.contextSha256 ??
        (memo && memo.originalRequestId === ref.originalRequestId
          ? memo.context.contextSha256
          : undefined);
      const { nativeDialoguePorts } = await import('../runtime/piDurable/dialogueHostRegistry');
      const resolved = await nativeDialoguePorts.readNativeReadContext?.({
        projectPath: projectDir,
        sessionId: ref.sessionId ?? sessionId,
        source: 'ordinary',
        originalRequestId: ref.originalRequestId,
        toolOccurrence: ref.toolOccurrence,
        ...(expected !== undefined ? { expectedContextSha256: expected } : {}),
      });
      abort.throwIfAborted();
      if (resolved?.status !== 'qualified')
        throw new Error(
          `read-context-unavailable:${resolved?.reason ?? 'legacy-missing-evidence'}`,
        );
      readContext = resolved.context;
      // Delete-before-set refreshes insertion order; trim the oldest session key at the cap.
      qualifiedReadContexts.delete(ref.sessionId ?? sessionId);
      if (qualifiedReadContexts.size >= QUALIFIED_READ_CONTEXT_MEMO_LIMIT) {
        const oldest = qualifiedReadContexts.keys().next().value;
        if (oldest !== undefined) qualifiedReadContexts.delete(oldest);
      }
      qualifiedReadContexts.set(ref.sessionId ?? sessionId, {
        originalRequestId: ref.originalRequestId,
        context: resolved.context,
      });
      return;
    }
    const { nativeDialoguePorts } = await import('../runtime/piDurable/dialogueHostRegistry');
    const resolved = await nativeDialoguePorts.readNativeReadContext?.({
      projectPath: projectDir,
      sessionId: ref.sessionId ?? sessionId,
      source: 'ordinary',
      originalRequestId: ref.originalRequestId,
      toolOccurrence: ref.toolOccurrence,
      expectedContextSha256: readContext?.contextSha256 ?? req.readContext?.contextSha256,
    });
    abort.throwIfAborted();
    if (resolved?.status !== 'qualified')
      throw new Error(`read-context-unavailable:${resolved?.reason ?? 'legacy-missing-evidence'}`);
    readContext = resolved.context;
    // Delete-before-set refreshes insertion order; trim the oldest session key at the cap.
    qualifiedReadContexts.delete(ref.sessionId ?? sessionId);
    if (qualifiedReadContexts.size >= QUALIFIED_READ_CONTEXT_MEMO_LIMIT) {
      const oldest = qualifiedReadContexts.keys().next().value;
      if (oldest !== undefined) qualifiedReadContexts.delete(oldest);
    }
    qualifiedReadContexts.set(ref.sessionId ?? sessionId, {
      originalRequestId: ref.originalRequestId,
      context: resolved.context,
    });
  };
  const readGuidanceRefusal = (reason: unknown) => {
    // This is an actual attempted read refused by the native gate. Do not echo
    // exception prose into the public usage summary or claim an acquired scope.
    const kinds: Partial<Record<string, NarrativeReadUsage['kind']>> = {
      query_story: 'story',
      query_relations: 'relations',
      query_world_state: 'world',
      query_world_slice: 'world',
      query_cognition: 'cognition',
      query_cognition_graph: 'cognition',
      query_promise: 'promise',
      find_world_refs: 'world',
      query_chapter_summary: 'world',
      build_world_snapshot: params.projection === 'cognition' ? 'cognition' : 'world',
    };
    const kind = kinds[toolId];
    const sourceChanged = isReadContextSourceChangedError(reason);
    const normalizedReason = sourceChanged
      ? READ_CONTEXT_SOURCE_CHANGED_REASON
      : reason instanceof Error
        ? reason.message
        : typeof reason === 'string' && reason
          ? reason
          : 'read-context-unavailable';
    const isScopeUnselectedReason =
      !sourceChanged &&
      (normalizedReason === 'read-context-unavailable:ancestor-unavailable' ||
        normalizedReason === 'ancestor-unavailable' ||
        normalizedReason === 'read-context-unavailable:legacy-missing-evidence' ||
        normalizedReason === 'legacy-missing-evidence');
    let coldStartNoChapters = false;
    let scopePending = false;
    let gap = 'read-context-unavailable';
    if (sourceChanged) {
      gap = 'read-context-source-changed';
    } else if (isScopeUnselectedReason) {
      coldStartNoChapters = isColdStartZeroChapterProject(projectDir);
      scopePending = !coldStartNoChapters;
      gap = coldStartNoChapters
        ? 'read-context-cold-start-no-chapters'
        : 'read-context-scope-pending';
    }
    const output = sourceChanged
      ? READ_CONTEXT_SOURCE_CHANGED_GUIDANCE
      : coldStartNoChapters
        ? READ_CONTEXT_COLD_START_NO_CHAPTERS_GUIDANCE
        : READ_CONTEXT_MISSING_GUIDANCE;
    return {
      title: toolId,
      output,
      metadata: {
        ok: false,
        reason: normalizedReason,
        readContextStatus: 'unavailable',
        coldStartNoChapters,
        scopePending,
        ...(kind
          ? {
              narrativeReadUsage: narrativeReadUsage(kind, undefined, {
                status: 'unavailable',
                gaps: [gap],
              }),
            }
          : {}),
      },
    };
  };
  const isColdStartStaticAssetCatalogTool = toolId === 'catalog_entries' || toolId === 'get_entry';
  let coldStartStaticBypass = false;
  if (narrativeRead) {
    try {
      await validateReadContext();
    } catch (error) {
      abort.throwIfAborted();
      const refusal = readGuidanceRefusal(error);
      if (
        isColdStartStaticAssetCatalogTool &&
        !isReadContextSourceChangedError(error) &&
        refusal.metadata?.coldStartNoChapters === true
      ) {
        coldStartStaticBypass = true;
      } else {
        return refusal;
      }
    }
  }
  // ── Raw narrative operand tools (raw-read scope macro 2026-10-23, required behaviors 1–3) ──
  // read_file / search touch raw bytes by path; chapter_read reads whole chapters by id;
  // list_files lists names (r4 P7: silent eligible-only listing — the leak is the name itself).
  // They are NOT blanket narrativeRead: eligibility is per-operand in the handlers
  // (fileHandlers classify + sceneGraphHandlers default projection), with chapter_read gated
  // here because its operand IS the chapter itself — so acquisition here is best-effort and
  // a scope-less call still reaches the handler's own per-operand refusal. r6: no operand
  // domain is scope-free (settings/** reclassified as narrative material by root ruling —
  // settingMdPaths indexes project long-form setting prose); best-effort acquisition only
  // means "don't fail the call at the wrapper", never "eligibility without a live check".
  // list_files joins the same best-effort acquisition (a derivable scope makes the listing
  // eligible-set bigger, not smaller) and never refuses at the wrapper — it is a silent
  // filter tool.
  const rawRead =
    toolId === 'read_file' ||
    toolId === 'search' ||
    toolId === 'chapter_read' ||
    toolId === 'list_files' ||
    toolId === 'parse_document' ||
    toolId === 'git_status' ||
    toolId === 'git_log' ||
    toolId === 'git_diff' ||
    toolId === 'propose_git_restore';
  const solverRawReadScope = rawRead ? currentNativeEnhancedSolverVisibility() : undefined;
  let rawAcquireError: unknown;
  if (rawRead && readContext === undefined) {
    try {
      await validateReadContext();
    } catch (error) {
      abort.throwIfAborted();
      rawAcquireError = error;
    }
  }
  if (
    rawRead &&
    readContext === undefined &&
    toolId !== 'chapter_read' &&
    isReadContextSourceChangedError(rawAcquireError)
  ) {
    if (
      toolId === 'read_file' ||
      toolId === 'parse_document' ||
      toolId === 'git_status' ||
      toolId === 'git_log' ||
      toolId === 'git_diff' ||
      toolId === 'propose_git_restore'
    ) {
      return readGuidanceRefusal(rawAcquireError);
    }
    return {
      title: toolId,
      output: READ_CONTEXT_SOURCE_CHANGED_GUIDANCE,
      metadata: {
        ok: false,
        count: 0,
        skipped: 0,
        reason: READ_CONTEXT_SOURCE_CHANGED_REASON,
        readContextStatus: 'unavailable',
        filteredNotice: READ_CONTEXT_SOURCE_CHANGED_GUIDANCE,
        filteredReasons: [READ_CONTEXT_SOURCE_CHANGED_REASON],
      },
    };
  }
  if (rawRead && readContext === undefined && toolId === 'chapter_read') {
    const { currentNativeToolOccurrence, nativeSourceHash } = await import(
      '../runtime/piDurable/nativeOperationTool'
    );
    const { resolveDelegatedReadChaptersParams } = await import(
      '@closure/pi-runtime-host/runtime/piDurable/nativeResearchManifest'
    );
    // Inside a live native operation occurrence with no derivable scope, the native operation /
    // receipt / replay channel governs the read (writer chains; no answered scope exists to bypass);
    // outside one, a chapter read with no qualified scope fails closed with question guidance.
    // The occurrence vouches ONLY for THIS read — same toolId (or read_chapters full_text delegation
    // for a listed chapterId with exact forwarded params), same project, same params
    // (nativeSourceHash, the identity comparator the native lane itself pins at its live
    // params-mismatch check): an unrelated occurrence (other tool / other chapter) never
    // vouches for a scope-less chapter read. Same identity discipline as the workbench-effect
    // path below (r4 P1).
    const occurrence = currentNativeToolOccurrence();
    const directMatch =
      occurrence?.toolId === 'chapter_read' &&
      occurrence.operation.projectPath === projectDir &&
      occurrence.paramsHash === nativeSourceHash(params);
    const delegatedMatch = (() => {
      if (
        !occurrence ||
        occurrence.toolId !== 'read_chapters' ||
        occurrence.operation.projectPath !== projectDir
      )
        return false;
      const requestedChapterId =
        typeof params?.chapterId === 'string' ? params.chapterId : undefined;
      if (!requestedChapterId || !requestedChapterId.trim()) return false;
      const verifiedParent = resolveDelegatedReadChaptersParams(occurrence);
      if (verifiedParent !== undefined) {
        if (
          typeof verifiedParent !== 'object' ||
          verifiedParent === null ||
          Array.isArray(verifiedParent)
        )
          return false;
        const occParams = verifiedParent as Record<string, unknown>;
        if (occParams.mode !== undefined && occParams.mode !== 'full_text') return false;
        const inChapterId = occParams.chapterId === requestedChapterId;
        const inChapterIds =
          Array.isArray(occParams.chapterIds) && occParams.chapterIds.includes(requestedChapterId);
        if (!inChapterId && !inChapterIds) return false;
        const rawExtra = occParams.params;
        if (
          rawExtra !== undefined &&
          (typeof rawExtra !== 'object' || rawExtra === null || Array.isArray(rawExtra))
        )
          return false;
        const expectedForwarded = {
          ...(rawExtra as Record<string, unknown> | undefined),
          chapterId: requestedChapterId,
        };
        return nativeSourceHash(params) === nativeSourceHash(expectedForwarded);
      }
      if (!params || typeof params !== 'object' || Array.isArray(params)) return false;
      if (nativeSourceHash(params) !== nativeSourceHash({ chapterId: requestedChapterId }))
        return false;
      return (
        occurrence.paramsHash ===
          nativeSourceHash({ mode: 'full_text', chapterId: requestedChapterId }) ||
        occurrence.paramsHash === nativeSourceHash({ chapterId: requestedChapterId }) ||
        occurrence.paramsHash ===
          nativeSourceHash({ mode: 'full_text', chapterIds: [requestedChapterId] })
      );
    })();
    if (!directMatch && !delegatedMatch) return readGuidanceRefusal(rawAcquireError);
  }
  if (toolId === 'chapter_read' && readContext !== undefined) {
    // Behavior 3: chapter_read qualifies the exact source chapter at H/T/POV before full text.
    // A character POV has no verified disclosure span here — it never reads a narrator's whole
    // chapter; a whole-book author plan is an author-plan structure readable only at author POV
    // (r4 P3, mirroring the sceneGraph predicate); a chapter-bounded scope admits exactly the
    // eligible chapters (author target-pre-edit included, bounded readers excluded — no
    // inheritance). T (story-time ceiling) is deliberately NOT enforced on raw chapter reads:
    // the traced ceiling semantics are story-time (never ordinal-comparable to chapter
    // ordinals), and chapter→story-time mapping needs the closure_chapter_summary window
    // producer integration — honest unsupported at this layer, H carries the chapter bound.
    if (readContext.pov.kind === 'character')
      return readGuidanceRefusal(new Error('read-context-character-unverified'));
    if (readContext.h.kind === 'whole-book-author-plan' && readContext.pov.kind !== 'author') {
      return readGuidanceRefusal(new Error('author-plan-scope-required'));
    }
    const { computeChapterGateFromReadContext } = await import('./toolHandlers/closureHandlers');
    const { enrichFactsWithEpisodeRefs } = await import('../db/narrativeReadQualification');
    const { readReadContextProjectFacts } = await import(
      '@closure/storage-engine/fs/readContextProjectFacts'
    );
    const gate = computeChapterGateFromReadContext(
      readContext,
      enrichFactsWithEpisodeRefs(projectDir, readReadContextProjectFacts(projectDir)) ?? {
        episodeOutlines: undefined,
        novelChapters: undefined,
      },
      { projectDir },
    );
    const chapterId = String(params?.chapterId ?? '')
      .trim()
      .replace(/\.md$/i, '');
    if (!chapterId) return readGuidanceRefusal(new Error('chapter-read-chapter-id-required'));
    const chapterReadTrack = resolveProjectEffectiveRatingTrack(projectDir, { readContext });
    if (
      !chapterReadTrack.allowAdult &&
      shouldExcludeChapterFromTrack(
        readProjectChapterTrackMetadata(projectDir, chapterId),
        chapterReadTrack.track,
      )
    )
      return readGuidanceRefusal(
        new Error('chapter-not-eligible:not-eligible:dual-track-isolated'),
      );
    if (gate.allowedChapterIds !== undefined && !gate.allowedChapterIds.includes(chapterId))
      return readGuidanceRefusal(
        new Error(
          `chapter-not-eligible:${gate.byChapterId.get(chapterId) ?? gate.fallbackChapterLabel}`,
        ),
      );
  }
  if (toolId === 'review_existing_chapter' && readContext !== undefined) {
    if (readContext.pov.kind !== 'author')
      return readGuidanceRefusal(new Error('author-plan-scope-required'));
    const { computeChapterGateFromReadContext } = await import('./toolHandlers/closureHandlers');
    const { enrichFactsWithEpisodeRefs } = await import('../db/narrativeReadQualification');
    const { readReadContextProjectFacts } = await import(
      '@closure/storage-engine/fs/readContextProjectFacts'
    );
    const gate = computeChapterGateFromReadContext(
      readContext,
      enrichFactsWithEpisodeRefs(projectDir, readReadContextProjectFacts(projectDir)) ?? {
        episodeOutlines: undefined,
        novelChapters: undefined,
      },
      { projectDir },
    );
    const rawReviewChId = typeof params?.chapterId === 'string' ? params.chapterId : '';
    const reviewChapterId = rawReviewChId.trim().replace(/\.md$/i, '');
    if (!reviewChapterId) return readGuidanceRefusal(new Error('chapter-read-chapter-id-required'));
    if (
      reviewChapterId === '.' ||
      /[\\/]|\.\.|[:\x00-\x1f\x7f]|[. ]$/.test(rawReviewChId) ||
      /[\\/]|\.\.|[:\x00-\x1f\x7f]|[. ]$/.test(reviewChapterId)
    )
      return readGuidanceRefusal(new Error('invalid-chapter-id'));
    const reviewTrack = resolveProjectEffectiveRatingTrack(projectDir, { readContext });
    if (
      !reviewTrack.allowAdult &&
      shouldExcludeChapterFromTrack(
        readProjectChapterTrackMetadata(projectDir, reviewChapterId),
        reviewTrack.track,
      )
    )
      return readGuidanceRefusal(
        new Error('chapter-not-eligible:not-eligible:dual-track-isolated'),
      );
    if (gate.allowedChapterIds !== undefined && !gate.allowedChapterIds.includes(reviewChapterId))
      return readGuidanceRefusal(
        new Error(
          `chapter-not-eligible:${gate.byChapterId.get(reviewChapterId) ?? gate.fallbackChapterLabel}`,
        ),
      );
  }
  if (
    toolId === 'review_episode_batch' &&
    readContext !== undefined &&
    readContext.pov.kind !== 'author'
  )
    return readGuidanceRefusal(new Error('author-plan-scope-required'));
  const bestEffortScopeRead =
    CRAFT_BEST_EFFORT_READ_TOOLS.has(toolId) ||
    toolId === 'query_world_tables' ||
    toolId === 'atlas_capabilities' ||
    toolId === 'chapter_list' ||
    toolId === 'review_episode_batch' ||
    toolId === 'project_structured_read' ||
    toolId === 'session_history_read' ||
    toolId === 'project_meta' ||
    toolId === 'world_sim_read' ||
    toolId === 'material_library_read' ||
    toolId === 'deep_inquiry_read' ||
    (toolId === 'deep_inquiry_control' && params?.action === 'living_tree_snapshot') ||
    toolId === 'web_fetch' ||
    toolId === 'wiki_read' ||
    (toolId === 'draw_variants' && params?.action === 'inspect') ||
    toolId === 'studio_prompt_edit' ||
    toolId === 'hindsight_read_summary';
  const bestEffortWriteScope =
    toolId === 'chapter_write' ||
    toolId === 'rewrite_passage' ||
    toolId === 'setting_md_update' ||
    toolId === 'write_file' ||
    toolId === 'run_audit_rescue' ||
    toolId === 'propose_visual_generation' ||
    toolId === 'deep_inquiry_apply' ||
    toolId === 'deep_inquiry_merge' ||
    toolId === 'deep_inquiry_discard_branch' ||
    toolId === 'deep_inquiry_start' ||
    toolId === 'deep_inquiry_steer' ||
    toolId === 'deep_inquiry_plan_change' ||
    toolId === 'deep_inquiry_decide' ||
    (toolId === 'deep_inquiry_control' && params?.action !== 'living_tree_snapshot') ||
    toolId === 'promote_research_cache' ||
    toolId === 'outline_update' ||
    toolId === 'episode_outlines_update' ||
    toolId === 'scene_graph_update' ||
    toolId === 'promise_ledger_update' ||
    toolId === 'story_decisions_update' ||
    toolId === 'genre_contract_update' ||
    toolId === 'creative_brief_update' ||
    toolId === 'creative_preferences_update' ||
    toolId === 'overview_update' ||
    toolId === 'emotion_curve_update' ||
    toolId === 'growth_curve_update' ||
    toolId === 'pacing_curve_update' ||
    toolId === 'info_release_map_update' ||
    toolId === 'arc_ledger_update' ||
    toolId === 'story_sync_apply' ||
    toolId === 'memory_update' ||
    toolId === 'world_table_define' ||
    toolId === 'world_table_mutate' ||
    toolId === 'screenwriting_blueprint_commit' ||
    toolId === 'record_author_opinion';
  let bestEffortAcquireError: unknown;
  if (
    (bestEffortScopeRead || bestEffortWriteScope || toolId === 'draw_variants') &&
    readContext === undefined &&
    req.nativeTurnReference?.originalRequestId
  ) {
    try {
      await validateReadContext();
    } catch (error) {
      abort.throwIfAborted();
      bestEffortAcquireError = error;
    }
  }
  if (
    (CRAFT_BEST_EFFORT_READ_TOOLS.has(toolId) ||
      toolId === 'project_structured_read' ||
      toolId === 'session_history_read' ||
      toolId === 'world_sim_read' ||
      toolId === 'deep_inquiry_read' ||
      (toolId === 'deep_inquiry_control' && params?.action === 'living_tree_snapshot')) &&
    readContext === undefined &&
    isReadContextSourceChangedError(bestEffortAcquireError)
  ) {
    return readGuidanceRefusal(bestEffortAcquireError);
  }
  if (
    CRAFT_BEST_EFFORT_READ_TOOLS.has(toolId) &&
    readContext !== undefined &&
    readContext.pov.kind !== 'author'
  ) {
    return readGuidanceRefusal(new Error('author-plan-scope-required'));
  }
  const executeHandler = async (): Promise<ToolExecuteResponse> => {
    // Read-context acquisition may await native qualification. The original solver
    // owner must still be current when the handler starts consuming raw operands.
    if (solverRawReadScope) {
      await solverRawReadScope.assertCurrent();
      throwIfAborted(abort);
    }
    // Single-gate persona sanitizer middleware (closes non-native bridge bypasses and all write/plan/memory/inquiry tools).
    let sanitizedParams = params;
    if (shouldSanitizeToolArgs(toolId) && params !== undefined && params !== null) {
      try {
        const persona = await readLeaderPersonaConfig({
          projectPath: projectDir,
          sessionId,
        });
        sanitizedParams = sanitizePersonaQuirksFromPayload(params, persona).value;
      } catch {
        sanitizedParams = sanitizePersonaQuirksFromPayload(params).value;
      }
    }
    if (verifiedShadowContext) {
      if (toolId === 'write_file') {
        const writeCheck = assertShadowWriteFileAllowed(verifiedShadowContext, sanitizedParams);
        if (!writeCheck.ok) {
          return {
            title: toolId,
            output: writeCheck.output,
            metadata: {
              ok: false,
              blockedReason: writeCheck.blockedReason,
              reason: writeCheck.blockedReason,
            },
          };
        }
      }
      const intercepted = await executeShadowInterceptedTool(
        verifiedShadowContext,
        toolId,
        sanitizedParams,
        readContext ?? buildShadowReadContext(verifiedShadowContext),
        abort,
      );
      if (intercepted !== null) return intercepted;
      if (mutating && isShadowPayloadDualTrackBlocked(verifiedShadowContext, sanitizedParams)) {
        return {
          title: toolId,
          output: `影子分支处于非成人轨（${verifiedShadowContext.effectiveRatingTrack}），禁止在 ${toolId} 中写入成人向受限内容。`,
          metadata: {
            ok: false,
            blockedReason: 'shadow-dual-track-denied',
            reason: 'shadow-dual-track-denied',
          },
        };
      }
    }
    let effectiveProjectDir = projectDir;
    if (verifiedShadowContext && !mutating) {
      const readDirResolution = resolveShadowReadOnlyProjectDir(
        verifiedShadowContext,
        toolId,
        sanitizedParams,
      );
      if (!readDirResolution.ok) {
        return {
          title: toolId,
          output: readDirResolution.output,
          metadata: {
            ok: false,
            blockedReason: readDirResolution.blockedReason,
            reason: readDirResolution.blockedReason,
          },
        };
      }
      effectiveProjectDir = readDirResolution.effectiveProjectDir;
      if (effectiveProjectDir !== projectDir) assertSafePath(effectiveProjectDir);
    }
    const effectiveParams = verifiedShadowContext
      ? mutating && !DIRECT_PARAMS_MUTATING_TOOLS.has(toolId) && toolId !== 'write_file'
        ? { ...sanitizedParams, autoApply: false }
        : sanitizedParams
      : mutating && !DIRECT_PARAMS_MUTATING_TOOLS.has(toolId)
        ? { ...sanitizedParams, autoApply: true }
        : sanitizedParams;
    const context: ToolHandlerContext = {
      params: effectiveParams,
      projectDir: effectiveProjectDir,
      sessionId,
      abort,
      ...(req.nativeTurnReference !== undefined
        ? { nativeTurnReference: req.nativeTurnReference }
        : {}),
      ...(readContext !== undefined ? { readContext } : {}),
      ...((narrativeRead && !coldStartStaticBypass) ||
      (toolId === 'atlas_capabilities' && readContext !== undefined)
        ? { validateReadContext }
        : {}),
      retrievalQuerySession: currentRetrievalQuerySession(),
    };
    const rawResult = verifiedShadowContext
      ? await handler(context)
      : usesWorkbenchDescription(toolId)
        ? await applyWorkbenchDescription(toolId, context, handler)
        : await handler(context);
    const result =
      verifiedShadowContext && mutating
        ? await applyShadowPatchResponse(verifiedShadowContext, toolId, rawResult)
        : rawResult;
    if (toolId === 'accept_chapter_candidate' && result.metadata?.applied === true) {
      void import('../graphRag/applicationProduction')
        .then((m) =>
          m.scheduleBestEffortSdkNwmPostWriteRefresh({
            projectPath: projectDir,
            reason: 'accept_chapter_candidate',
            signal: abort,
          }),
        )
        .catch(() => undefined);
    }
    const assertSourceOccurrenceDelivery = context.assertSourceOccurrenceDelivery;
    throwIfAborted(abort);
    if (narrativeRead && !coldStartStaticBypass) await validateReadContext();
    // Raw operands revalidate the same scope/source before the result escapes (behavior 2):
    // a scope that drifted mid-read never leaks its output. r6: revalidation covers EVERY raw
    // operand whose eligibility depends on the captured reference context — settings and
    // unknown operands included (root ruling 2); a transported readContext or unchanged lexical
    // filename is not a substitute for the live check. A drifted revalidation surfaces as the
    // guidance refusal shape (metadata.reason carries the drift code), not a raw throw.
    // Scope-less reads (readContext undefined — no scope qualified them) skip as before; their
    // per-operand refusal already happened in the handler.
    if (rawRead && readContext !== undefined) {
      try {
        await validateReadContext();
      } catch (error) {
        abort.throwIfAborted();
        return readGuidanceRefusal(error);
      }
    }
    if (!narrativeRead && bestEffortScopeRead && readContext !== undefined) {
      try {
        await validateReadContext();
      } catch (error) {
        abort.throwIfAborted();
        return readGuidanceRefusal(error);
      }
    }
    // Requalification also awaits. Never release bytes, names or counts after the
    // actual solver owner/source has changed, even if the H/T/POV still qualifies.
    if (solverRawReadScope) {
      await solverRawReadScope.assertCurrent();
      throwIfAborted(abort);
    }
    // A computed change description is never a successful application or a new approval queue.
    if (
      mutating &&
      ['field_patch', 'setting_md_patch', 'author_profile_patch', 'passage'].includes(
        String(result.metadata?.type),
      )
    ) {
      return {
        title: result.title,
        output: `修改尚未落盘：${result.output}`,
        metadata: {
          type: 'workbench-effect-refused',
          reason: 'unapplied-change-description',
          applied: false,
        },
      };
    }
    // The handler's captured witnesses must survive the caller's final asynchronous validation.
    try {
      assertSourceOccurrenceDelivery?.();
    } catch (error) {
      abort.throwIfAborted();
      return fitSourceOccurrenceOutputBudget(toolId, params, readGuidanceRefusal(error));
    }
    try {
      const { trackScope: sessionTrackScope } = resolveSessionTrackScope(projectDir, sessionId);
      let allowAdult = verifiedShadowContext
        ? doesEffectiveRatingTrackAllowAdult(verifiedShadowContext.effectiveRatingTrack)
        : doesEffectiveRatingTrackAllowAdult(
            resolveProjectEffectiveRatingTrack(projectDir, { readContext, sessionTrackScope })
              .track,
          );
      if (allowAdult && !verifiedShadowContext) {
        const explicitCh =
          typeof params?.chapterId === 'string' && params.chapterId.trim()
            ? params.chapterId.trim().replace(/\.md$/i, '')
            : undefined;
        const rawTargetPath =
          typeof params?.filePath === 'string' && params.filePath.trim()
            ? params.filePath.trim()
            : typeof params?.filepath === 'string' && params.filepath.trim()
              ? params.filepath.trim()
              : undefined;
        const realProjectRoot = existsSync(projectDir)
          ? realpathSync.native(path.resolve(projectDir))
          : path.resolve(projectDir);
        const resolvedTargetPath = rawTargetPath
          ? (() => {
              const full = path.resolve(projectDir, rawTargetPath);
              return existsSync(full) ? realpathSync.native(full) : full;
            })()
          : undefined;
        const relTargetPath = resolvedTargetPath
          ? path.relative(realProjectRoot, resolvedTargetPath).replace(/\\/g, '/')
          : undefined;
        const queriedCh =
          explicitCh ??
          (resolvedTargetPath
            ? (chapterIdOfChapterFilePath(resolvedTargetPath, realProjectRoot) ??
              /^chapters\/([^/]+)\.md$/i.exec(relTargetPath ?? '')?.[1])
            : undefined);
        if (queriedCh)
          allowAdult = doesEffectiveRatingTrackAllowAdult(
            resolveProjectEffectiveRatingTrack(projectDir, {
              targetChapterId: queriedCh,
              sessionTrackScope,
            }).track,
          );
      }
      if (result && typeof result === 'object')
        Object.defineProperty(result, AUTHORITATIVE_ALLOW_ADULT_SYMBOL, {
          value: allowAdult,
          enumerable: false,
          configurable: true,
        });
    } catch {
      /* Fail-Closed: omitting symbol defaults unified-retrieval to allowAdult=false. */
    }
    return result;
  };
  const execute = async (): Promise<ToolExecuteResponse> => {
    if (toolId !== 'read_file' || !solverRawReadScope?.readFile) return executeHandler();
    const ref = req.nativeTurnReference;
    if (!ref?.toolOccurrence || !ref.originalRequestId)
      throw new Error('native-enhanced-material-original-required');
    if (typeof params.filePath !== 'string' || params.filePath.trim().length === 0)
      throw new Error('native-enhanced-material-path-invalid');
    if (
      (params.offset !== undefined &&
        (typeof params.offset !== 'number' ||
          !Number.isSafeInteger(params.offset) ||
          params.offset < 0)) ||
      (params.limit !== undefined &&
        (typeof params.limit !== 'number' ||
          !Number.isSafeInteger(params.limit) ||
          params.limit < 1))
    )
      throw new Error('native-enhanced-material-pagination-invalid');
    return solverRawReadScope.readFile(
      {
        operation: {
          projectPath: projectDir,
          sessionId: ref.sessionId ?? sessionId,
          originalRequestId: ref.originalRequestId,
        },
        toolOccurrence: ref.toolOccurrence,
        path: params.filePath,
        ...(params.offset === undefined ? {} : { offset: params.offset }),
        ...(params.limit === undefined ? {} : { limit: params.limit }),
      },
      executeHandler,
    );
  };
  if (
    (ALL_DEEP_INQUIRY_TOOL_IDS.includes(toolId as (typeof ALL_DEEP_INQUIRY_TOOL_IDS)[number]) ||
      toolId === 'deep_inquiry_merge' ||
      toolId === 'deep_inquiry_discard_branch') &&
    currentChainNodeScope() != null
  ) {
    throw new Error('deep-inquiry-tools-forbidden-in-chapter-chain');
  }
  const mutating =
    !NON_MUTATING_PROPOSAL_OR_READ_TOOLS.has(toolId) &&
    !isConditionalReadonlyToolInvocation(toolId, params) &&
    (classifyTool(toolId) !== 'read' ||
      WORKBENCH_DERIVED_WRITES.has(toolId) ||
      toolId === 'deep_inquiry_merge' ||
      toolId === 'deep_inquiry_discard_branch');
  if (
    toolId === 'run_audit_rescue' ||
    toolId === 'review_episode_batch' ||
    toolId === 'review_existing_chapter' ||
    toolId === 'analyze_image'
  )
    assertNotShowcaseSandboxBilling({ projectDir });
  if (!mutating) return execute();
  assertNotShowcaseSandboxWrite(projectDir);
  if (verifiedShadowContext) {
    return execute();
  }
  const isAtlasBootstrap = toolId === 'atlas_operation' && isAtlasBootstrapOperationInput(params);
  if (toolId === 'atlas_operation' || toolId === 'atlas_edit') {
    const hasRootStep = hasCurrentRootAtlasStep(req);
    if (!isAtlasBootstrap || hasRootStep) {
      const retained = await readAtlasAgentOperationResult(req);
      if (retained !== undefined) return retained;
    }
    if ((toolId === 'atlas_operation' && !isAtlasBootstrap) || hasRootStep) {
      await captureAtlasAgentOperationParent(req);
    }
  }
  if (toolId === 'atlas_edit' && !hasCurrentRootAtlasStep(req)) {
    const retained = await readAtlasAgentEditResult(req);
    if (retained !== undefined) return retained;
    await captureAtlasAgentEditParent(req);
  }
  if (toolId === 'atlas_edit' || toolId === 'atlas_operation') {
    const gate = readCurrentRootAtlasGate(req);
    if (gate !== undefined) return execute();
    if (toolId === 'atlas_operation' && !isAtlasBootstrap)
      throw new Error('atlas-operation-root-gate-required');
  }
  assertWorkbenchSourceEffectSupported(toolId, params, projectDir);
  const { nativeDialoguePorts } = await import('../runtime/piDurable/dialogueHostRegistry');
  let origin = req.nativeTurnReference?.originalRequestId;
  let authoritySessionId = sessionId;
  let qualifyManualSummary: (() => Promise<void>) | undefined;
  let qualifyLedger: (() => Promise<void>) | undefined;
  let assertLedgerCurrent: (() => void) | undefined;
  if (toolId === 'record_episode_mentions' || toolId === 'feedback_ledger_write') {
    const operation = currentNativeChapterOperation(),
      scope = currentChainNodeScope();
    if (
      !operation ||
      !scope ||
      operation.projectPath !== projectDir ||
      scope.projectPath !== projectDir ||
      (toolId === 'feedback_ledger_write'
        ? !scope.effectSessionId || sessionId !== scope.effectSessionId
        : sessionId !== scope.parentSessionId && sessionId !== operation.operation?.sessionId)
    )
      throw new Error('workbench-ledger-current-operation-required');
    const { nativeSourceHash, currentNativeToolOccurrence } = await import(
      '../runtime/piDurable/nativeOperationTool'
    );
    const { readNativeChapterAcceptedInputDetached } = await import(
      '../runtime/piDurable/dialogueHost'
    );
    const { assertNativeChapterLedgerScope } = await import(
      '../runtime/piDurable/nativeChapterAcceptedInput'
    );
    const runId = scope.chainRunId,
      execution = scope.nativeExecution;
    let originalIdentity: string | undefined;
    let parentIdentity: string | undefined;
    qualifyLedger = async () => {
      throwIfAborted(abort);
      const currentExecution = scope.nativeExecution;
      if (
        currentNativeChapterOperation() !== operation ||
        currentChainNodeScope() !== scope ||
        scope.chainRunId !== runId ||
        !execution ||
        !currentExecution ||
        currentExecution.runId !== execution.runId ||
        currentExecution.nodeId !== execution.nodeId ||
        currentExecution.attempt !== execution.attempt
      )
        throw new Error('workbench-ledger-current-node-changed');
      const occurrence = currentNativeToolOccurrence();
      if (toolId === 'record_episode_mentions') {
        if (
          !operation.operation ||
          !occurrence ||
          occurrence.toolId !== toolId ||
          occurrence.paramsHash !== nativeSourceHash(params) ||
          occurrence.operation.projectPath !== projectDir ||
          nativeSourceHash(occurrence.operation) !== nativeSourceHash(operation.operation)
        )
          throw new Error('workbench-ledger-native-occurrence-required');
        await occurrence.assertCurrent();
      }
      // A native mention occurrence already performs source validation in its self-scoped
      // guard. Feedback uses the actual chapter operation, not a source-mutation occurrence.
      const original =
        toolId === 'record_episode_mentions'
          ? occurrence!.operation
          : await operation.checkpointOperation();
      if (!original || original.projectPath !== projectDir)
        throw new Error('workbench-ledger-original-required');
      const accepted = readNativeChapterAcceptedInputDetached(original);
      assertNativeChapterLedgerScope(accepted, scope, toolId, params);
      const parent =
        accepted.original.kind === 'manual-chapter'
          ? accepted.original.author.operation
          : accepted.original.parent;
      const transported = req.nativeTurnReference;
      if (
        transported &&
        !(
          (transported.sessionId ?? sessionId) === original.sessionId &&
          transported.originalRequestId === original.originalRequestId &&
          !transported.toolOccurrence
        ) &&
        !(
          (transported.sessionId ?? sessionId) === parent.sessionId &&
          transported.originalRequestId === parent.originalRequestId &&
          accepted.original.kind === 'ordinary-chapter' &&
          nativeSourceHash(transported.toolOccurrence ?? null) ===
            nativeSourceHash(accepted.original.occurrence)
        )
      )
        throw new Error('workbench-ledger-transported-original-mismatch');
      const identity = nativeSourceHash({
        operation: original,
        original: accepted.original,
        historical: accepted.historical,
        episodeId: accepted.episodeId,
      });
      const authority = nativeSourceHash(parent);
      if (
        (originalIdentity !== undefined && originalIdentity !== identity) ||
        (parentIdentity !== undefined && parentIdentity !== authority)
      )
        throw new Error('workbench-ledger-original-changed');
      originalIdentity = identity;
      parentIdentity = authority;
      origin = parent.originalRequestId;
      authoritySessionId = parent.sessionId;
      // Keep the exact body/checkpoint/payload proof current after awaited
      // Workbench admission as well, including the installed writer guard.
      assertLedgerCurrent = () => {
        throwIfAborted(abort);
        if (currentNativeChapterOperation() !== operation || currentChainNodeScope() !== scope)
          throw new Error('workbench-ledger-current-node-changed');
        const current = readNativeChapterAcceptedInputDetached(original);
        assertNativeChapterLedgerScope(current, scope, toolId, params);
        if (
          nativeSourceHash({
            operation: original,
            original: current.original,
            historical: current.historical,
            episodeId: current.episodeId,
          }) !== identity
        )
          throw new Error('workbench-ledger-original-changed');
      };
      throwIfAborted(abort);
    };
    await qualifyLedger();
  } else if (toolId === 'materialize_chapter_summary' && !req.nativeTurnReference?.toolOccurrence) {
    const operation = currentNativeChapterOperation(),
      scope = currentChainNodeScope();
    const execution = scope?.nativeExecution;
    if (
      !operation ||
      !scope ||
      !execution ||
      scope.chainNodeId !== 'chapter-summary-node' ||
      execution.nodeId !== scope.chainNodeId ||
      scope.projectPath !== projectDir ||
      operation.projectPath !== projectDir ||
      scope.parentSessionId !== sessionId ||
      execution.runId !== operation.executionKey ||
      !scope.chainRunId ||
      !Number.isSafeInteger(execution.attempt) ||
      execution.attempt < 1 ||
      !nativeDialoguePorts.readNativeManualChapter ||
      !nativeDialoguePorts.readNativeChapterCheckpoint ||
      !nativeDialoguePorts.readNativeManualChapterLanding
    )
      throw new Error('workbench-summary-current-chain-required');
    const runId = scope.chainRunId,
      attempt = execution.attempt;
    const original = await operation.checkpointOperation();
    if (
      !original ||
      original.projectPath !== projectDir ||
      original.sessionId !== sessionId ||
      origin !== original.originalRequestId ||
      req.nativeTurnReference?.sessionId !== sessionId
    )
      throw new Error('workbench-summary-original-required');
    const { nativeSourceHash } = await import('../runtime/piDurable/nativeOperationTool');
    const { withNativeReadonlySnapshot } = await import(
      '@closure/pi-runtime-host/runtime/piDurable/nativeReadonlySnapshot'
    );
    qualifyManualSummary = async () => {
      throwIfAborted(abort);
      if (
        currentNativeChapterOperation() !== operation ||
        currentChainNodeScope() !== scope ||
        scope.chainRunId !== runId ||
        scope.nativeExecution?.attempt !== attempt ||
        scope.nativeExecution.runId !== operation.executionKey ||
        scope.nativeExecution.nodeId !== 'chapter-summary-node'
      )
        throw new Error('workbench-summary-current-chain-changed');
      const actual = await operation.checkpointOperation();
      if (nativeSourceHash(actual) !== nativeSourceHash(original))
        throw new Error('workbench-summary-original-changed');
      const manual = await nativeDialoguePorts.readNativeManualChapter!({ operation: original });
      if (
        manual.cancelled ||
        manual.result ||
        manual.author.operation.projectPath !== projectDir ||
        manual.author.operation.sessionId !== sessionId ||
        manual.author.operation.originalRequestId !== origin ||
        params.episodeId !== manual.request.episodeId
      )
        throw new Error('workbench-summary-manual-original-required');
      // Read the current running/claimed checkpoint as evidence only. The active
      // operation above still performs normal source, cancellation and budget checks.
      const checkpoint = await nativeDialoguePorts.readNativeChapterCheckpoint!({
        projectPath: projectDir,
        parentSessionId: sessionId,
        forCancellation: true,
      });
      const snapshot = checkpoint?.snapshot as
        | {
            runId: string;
            status: string;
            currentNodeId: string | null;
            artifacts: Record<string, unknown>;
          }
        | undefined;
      const candidate = snapshot?.artifacts.chapter_accept as ChapterAcceptArtifact | undefined;
      const landing = snapshot?.artifacts.native_manual_pre_extraction_landing as
        | { candidate?: unknown; result?: { metadata?: { type?: string; applied?: boolean } } }
        | undefined;
      const native = snapshot?.artifacts.native_chain_execution as
        | {
            executionKey: string;
            parentSessionId: string;
            nodes: Record<string, { attempt: number; completed: boolean }>;
          }
        | undefined;
      const previous = native?.nodes['chapter-summary-node'];
      const stopped = snapshot?.currentNodeId;
      // A later presentation run retains the original accepted body. Only the
      // exact consumed native checkpoint can qualify that explicit derived retry.
      const retry =
        !!checkpoint &&
        snapshot?.status === 'paused' &&
        runId !== snapshot.runId &&
        (stopped === 'world-merge-node' || stopped === 'chapter-summary-node') &&
        native?.nodes[stopped]?.completed === false &&
        withNativeReadonlySnapshot(projectDir, (tx) => {
          const row = tx.getSync<{
            status: string;
            claim_id: string | null;
            run_id: string;
            revision: number;
            snapshot_hash: string;
          }>(
            'SELECT status,claim_id,run_id,revision,snapshot_hash FROM closure_pi_chapter_current WHERE project_path=? AND parent_session_id=?',
            projectDir,
            sessionId,
          );
          return (
            row?.status === 'consumed' &&
            !!row.claim_id &&
            row.run_id === checkpoint.ref.runId &&
            row.revision === checkpoint.ref.revision &&
            row.snapshot_hash === checkpoint.ref.snapshotHash
          );
        });
      const resumedFromBodyRun =
        !!checkpoint &&
        !!candidate &&
        snapshot?.status === 'running' &&
        snapshot.runId === runId &&
        candidate.runId !== snapshot.runId &&
        native?.nodes['route-agent']?.completed === true &&
        withNativeReadonlySnapshot(projectDir, (tx) => {
          const prior = tx.getSync<{ operation_json: string }>(
            'SELECT operation_json FROM closure_pi_chapter_checkpoints WHERE project_path=? AND parent_session_id=? AND run_id=? ORDER BY revision DESC LIMIT 1',
            projectDir,
            sessionId,
            candidate.runId,
          );
          return (
            !!prior &&
            nativeSourceHash(JSON.parse(prior.operation_json)) === nativeSourceHash(original)
          );
        });
      if (
        !checkpoint ||
        !snapshot ||
        !candidate ||
        !native ||
        !['running', 'paused'].includes(snapshot.status) ||
        nativeSourceHash(checkpoint.operation) !== nativeSourceHash(original) ||
        checkpoint.ref.runId !== snapshot.runId ||
        (candidate.runId !== snapshot.runId && !retry && !resumedFromBodyRun) ||
        candidate.chapterId !== manual.chapterId ||
        native.executionKey !== execution.runId ||
        native.parentSessionId !== sessionId ||
        attempt !==
          (previous
            ? previous.attempt +
              (previous.completed || (retry && stopped === 'chapter-summary-node') ? 1 : 0)
            : 1) ||
        nativeSourceHash(landing?.candidate ?? null) !== nativeSourceHash(candidate) ||
        landing?.result?.metadata?.type !== 'workbench-chapter-landed' ||
        landing.result.metadata.applied !== true ||
        nativeSourceHash(snapshot.artifacts.chapter_creation_plan ?? null) !==
          nativeSourceHash(manual.createPlan ?? null)
      )
        throw new Error('workbench-summary-current-candidate-required');
      const receipt = await nativeDialoguePorts.readNativeManualChapterLanding!({
        author: manual.author,
        params: {
          chapterId: candidate.chapterId,
          runId: candidate.runId,
          candidate: candidate.candidate,
          ...(candidate.storyDecisions?.length ? { storyDecisions: candidate.storyDecisions } : {}),
          ...(manual.createPlan
            ? { createPlan: manual.createPlan, episodeId: manual.request.episodeId }
            : {}),
        },
      });
      if (!receipt) throw new Error('workbench-summary-body-receipt-required');
    };
    await qualifyManualSummary();
  } else if (!origin || !req.nativeTurnReference?.toolOccurrence) {
    const { currentNativeToolOccurrence, nativeSourceHash } = await import(
      '../runtime/piDurable/nativeOperationTool'
    );
    const { parseNativeOperationSnapshot } = await import(
      '@closure/pi-runtime-host/runtime/piDurable/nativeOperation'
    );
    const current = currentNativeToolOccurrence();
    if (
      ![
        'accept_chapter_candidate',
        'story_sync_apply',
        'write_world_events',
        'amend_world_state',
        'promise_ledger_update',
        'arc_ledger_update',
        'record_episode_mentions',
        'record_arc_audit',
        'relationship_graph_update',
        'relationship_graph_apply',
      ].includes(toolId) ||
      !current ||
      current.toolId !== toolId ||
      current.paramsHash !== nativeSourceHash(params) ||
      current.operation.projectPath !== projectDir ||
      (toolId !== 'write_world_events' && current.operation.sessionId !== sessionId) ||
      !nativeDialoguePorts.readNativeOperationSourceRevisions ||
      !nativeDialoguePorts.readNativeManualChapter
    )
      throw new Error('workbench-effect-native-operation-required');
    await current.assertCurrent();
    const revisions = await nativeDialoguePorts.readNativeOperationSourceRevisions({
      operation: current.operation,
    });
    const snap = parseNativeOperationSnapshot(revisions['closure.operation']);
    if (snap.rootKind === 'manual-chapter') {
      const manual = await nativeDialoguePorts.readNativeManualChapter({
        operation: current.operation,
      });
      if (
        (toolId !== 'write_world_events' && manual.author.operation.sessionId !== sessionId) ||
        manual.author.operation.projectPath !== projectDir ||
        manual.cancelled ||
        manual.result
      )
        throw new Error('workbench-effect-manual-original-required');
      origin = manual.author.operation.originalRequestId;
      authoritySessionId = manual.author.operation.sessionId;
    } else if (
      snap.rootKind === 'child' &&
      snap.rootSource === 'chapter-chain' &&
      snap.parentOperation?.toolOccurrence?.toolName === 'write_chapter' &&
      snap.parentOperation.operation.projectPath === projectDir
    ) {
      origin = snap.parentOperation.operation.originalRequestId;
      authoritySessionId = snap.parentOperation.operation.sessionId;
    } else {
      throw new Error('workbench-effect-manual-purpose-required');
    }
  }
  if (!origin) throw new Error('workbench-effect-original-required');
  const targets = workbenchEffectTargets(toolId, params, projectDir);
  const effect = { taskId: origin, toolId, targets };
  const input = {
    projectPath: projectDir,
    sessionId: authoritySessionId,
    originalRequestId: origin,
    effect,
  };
  const qualify = async (): Promise<void> => {
    throwIfAborted(abort);
    if (!nativeDialoguePorts.assertNativeWorkbenchEffect)
      throw new Error('workbench-effect-authority-unavailable');
    await qualifyLedger?.();
    await qualifyManualSummary?.();
    await nativeDialoguePorts.assertNativeWorkbenchEffect(input);
    assertLedgerCurrent?.();
  };
  await qualify();
  if (!nativeDialoguePorts.prepareNativeWorkbenchEffect)
    throw new Error('workbench-effect-checkpoint-unavailable');
  // Checkpoint happens before installing the writer guard: it records saved author content,
  // while actual project writers requalify inside the existing project lock immediately before work.
  await nativeDialoguePorts.prepareNativeWorkbenchEffect(input);
  return withWorkbenchWriteGuard(projectDir, qualify, async () => {
    await qualify();
    return execute();
  });
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  throw signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError');
}

/**
 * List all registered tool IDs (for Shell capability reporting).
 */
export function listRegisteredTools(): string[] {
  return [...handlers.keys()];
}
