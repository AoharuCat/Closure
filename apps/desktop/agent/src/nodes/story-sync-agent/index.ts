import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import * as yaml from 'yaml';
import type {
  CardSchemaSpec,
  CreativeFieldKey,
  CustomWorldTableDef,
  ReusableAgentNodeContract,
  ThinkingControl,
} from '@closure/shared-contracts';
import {
  creativeFieldKeys,
  isAdultOnlyAssetCard,
  projectTableSchemaShorthand,
  resolveEffectiveRatingTrack,
} from '@closure/shared-contracts';
import {
  buildStorySyncMessages,
  parseStorySyncResponse,
  SYSTEM_PROMPT,
  type FieldVersionMap,
} from '@closure/story-sync';
import type { AgentNode, NodeResult, NodeRunInput } from '../../contracts/run';
import { deriveStorySyncByRules } from './rules';
import { isAbortError, type GenerateFn } from '../llm-node';
import { resolveEpisodeId } from '../nodeArtifactHelpers';
import type { GenerationDelta } from '../../provider/ipc-provider';
import { logger } from '../../logger';
import { isShowcaseSandboxPath } from '../../runtime/drawVariants';
import { extractChapterRuleOverrides, loadProjectWritingRulesSync } from '../../writing-rules';
import {
  isAdultMarkedSchemaRecord as isAdultMarkedRecord,
  resolvePostWriteDualTrackPolicy,
  sanitizeCardSchemaForPublicTrack as sanitizeCardSchemaForTrack,
  sanitizeStorySyncPatchesForFactsOnly,
} from '../postWriteDualTrackPolicy';
import {
  prepareBlindSettingDocsForStorySync,
  verifyStorySyncSettingMdPatches,
} from './settingMdBlindSync';

// story-sync-agent node: extracts minimal safe setting patches from generated chapters.
// Uses LLM extraction when deps.llm.generate is injected, falling back to rules on non-abort errors.

const CREATIVE_SET = new Set<string>(creativeFieldKeys);

export const STORY_SYNC_CONTRACT: ReusableAgentNodeContract = {
  nodeId: 'story-sync-agent',
  displayName: 'Story Sync Agent',
  inputSchemaName: 'storySyncInput',
  outputSchemaName: 'storySyncOutput',
  requiredArtifactKeys: ['draft.initial'],
  producedArtifactKeys: ['story.sync'],
  sideEffects: ['apply_patch'],
};

/** draft.initial artifact 的可读形态（DraftArtifact + 可选 llmPatches，defensive 容忍额外字段）。 */
interface DraftLike {
  text?: string;
  content?: string;
  chapterId?: string;
  llmPatches?: unknown;
}

export interface StorySyncNodeDeps {
  llm?: {
    generate: GenerateFn;
    modelRef?: { keyId: string; modelId: string };
    thinking?: ThinkingControl;
    fallbacks?: import('@closure/shared-contracts').GenerateFallbackEntry[];
    taskType?: string;
    signal?: AbortSignal;
    onDelta?: (d: { messageId: string; channel: 'text' | 'reasoning'; delta: string }) => void;
  };
  projectPath?: string;
}

/** loadStorySyncContext 产出：prompt.ts userPayload 期望的 context 子集 + fieldVersions。 */
export interface StorySyncProjectContext {
  chapterNumber?: number;
  novelTitle?: string;
  creativeBrief?: unknown;
  worldSetting?: unknown;
  assetCards?: unknown;
  relationshipGraph?: unknown;
  episodeOutlines?: unknown;
  growthCurve?: unknown;
  pacingCurve?: unknown;
  emotionCurve?: unknown;
  cardSchema?: unknown;
  customWorldTables?: unknown;
  /** 各 creative field 当前 field_metadata.version（prompt 规则 4 版本回显源 + enforceSafety 版本锁源）。 */
  fieldVersions: FieldVersionMap;
}

const BOM_CHAR_CODE = 0xfeff;

export interface LoadStorySyncContextOptions {
  allowAdult?: boolean;
  artifacts?: Record<string, unknown>;
}

export function resolveStorySyncAllowAdult(
  projectPath: string | undefined,
  episodeId: string | undefined,
  options?: LoadStorySyncContextOptions,
): boolean {
  if (projectPath && isShowcaseSandboxPath(projectPath)) return false;
  if (typeof options?.allowAdult === 'boolean') return options.allowAdult;
  if (!projectPath) return false;
  try {
    const rulesConfig = loadProjectWritingRulesSync(projectPath, options?.artifacts);
    if (!rulesConfig) return false;
    const overrides = extractChapterRuleOverrides(options?.artifacts ?? {}, {
      projectPath,
      episodeId,
    });
    const decision = resolveEffectiveRatingTrack({
      bookDistributionProfile: rulesConfig.bookDistributionProfile,
      chapterDistributionMode: overrides?.distributionPolicy?.distributionMode,
      chapterCanonMemoryPolicy: overrides?.distributionPolicy?.canonMemoryPolicy,
    });
    return decision.allowAdult;
  } catch {
    return false;
  }
}

/**
 * 读 project.yaml 组装 story-sync 提取 context（agent 直读，mirror write-chapter loadChainProjectInput /
 * diagnose-impacts loadDiagnoseProjectInput 的 BOM-strip + malformed → graceful 模式）。
 *
 * Wave 10（S1-P0-5）：接入 Fail-Closed 双轨成人隔离（默认 `allowAdult = false`），在 `!allowAdult` 下
 * 严格剥离成人资产卡、成人关系节点/边、成人集纲、成人自定义 Schema 分类/字段与成人系统表。
 */
export async function loadStorySyncContext(
  projectPath: string | undefined,
  episodeId: string | undefined,
  options?: LoadStorySyncContextOptions,
): Promise<StorySyncProjectContext | null> {
  if (!projectPath) return null;
  const allowAdult = resolveStorySyncAllowAdult(projectPath, episodeId, options);
  let raw: string;
  try {
    raw = await readFile(path.join(projectPath, 'project.yaml'), 'utf8');
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'story-sync: project.yaml unreadable → degraded empty context',
    );
    return null;
  }
  const bomStripped = raw.charCodeAt(0) === BOM_CHAR_CODE ? raw.slice(1) : raw;
  let parsed: unknown;
  try {
    parsed = yaml.parse(bomStripped);
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), projectPath },
      'story-sync: project.yaml malformed yaml → degraded empty context',
    );
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;

  // 先加载原始 card-schema（供 isAdultOnlyAssetCard 识别成人自定义分类），再按 allowAdult 过滤后注入 context。
  let rawCardSchema: CardSchemaSpec | undefined;
  let rawCardSchemaObj: Record<string, unknown> | undefined;
  try {
    const schemaRaw = await readFile(
      path.join(projectPath, '.closure', 'setting', 'card-schema.yaml'),
      'utf8',
    );
    const schemaObj = yaml.parse(
      schemaRaw.charCodeAt(0) === BOM_CHAR_CODE ? schemaRaw.slice(1) : schemaRaw,
    );
    if (schemaObj && typeof schemaObj === 'object' && !Array.isArray(schemaObj)) {
      rawCardSchemaObj = schemaObj as Record<string, unknown>;
      rawCardSchema = schemaObj as CardSchemaSpec;
    }
  } catch {
    // 缺省无自定义卡片 schema，正常跳过
  }

  const context: StorySyncProjectContext = { fieldVersions: {} };
  if (obj.creative_brief !== undefined) context.creativeBrief = obj.creative_brief;
  if (obj.world_setting !== undefined) context.worldSetting = obj.world_setting;

  const hiddenAdultCardIds = new Set<string>();
  if (Array.isArray(obj.asset_cards)) {
    if (allowAdult) {
      context.assetCards = obj.asset_cards;
    } else {
      context.assetCards = obj.asset_cards.filter((card) => {
        if (isAdultOnlyAssetCard(card, rawCardSchema) || isAdultMarkedRecord(card)) {
          const cid = card && typeof card === 'object' ? (card as { id?: unknown }).id : undefined;
          if (typeof cid === 'string' && cid.trim().length > 0) hiddenAdultCardIds.add(cid.trim());
          return false;
        }
        return true;
      });
    }
  }

  if (obj.relationship_graph !== undefined) {
    if (
      allowAdult ||
      !obj.relationship_graph ||
      typeof obj.relationship_graph !== 'object' ||
      Array.isArray(obj.relationship_graph)
    ) {
      context.relationshipGraph = obj.relationship_graph;
    } else {
      const graphObj = obj.relationship_graph as Record<string, unknown>;
      const rawNodes = Array.isArray(graphObj.nodes) ? graphObj.nodes : [];
      const hiddenNodeIds = new Set<string>();
      const visibleNodes = rawNodes.filter((n) => {
        if (!n || typeof n !== 'object') return false;
        const rec = n as Record<string, unknown>;
        const assetCardId = typeof rec.assetCardId === 'string' ? rec.assetCardId.trim() : '';
        if (
          isAdultOnlyAssetCard(n, rawCardSchema) ||
          isAdultMarkedRecord(n) ||
          (assetCardId && hiddenAdultCardIds.has(assetCardId))
        ) {
          if (typeof rec.id === 'string' && rec.id.trim().length > 0)
            hiddenNodeIds.add(rec.id.trim());
          return false;
        }
        return true;
      });
      const rawEdges = Array.isArray(graphObj.edges) ? graphObj.edges : [];
      const visibleEdges = rawEdges.filter((e) => {
        if (!e || typeof e !== 'object') return false;
        const rec = e as Record<string, unknown>;
        const fromId = typeof rec.from === 'string' ? rec.from.trim() : '';
        const toId = typeof rec.to === 'string' ? rec.to.trim() : '';
        if (
          isAdultOnlyAssetCard(e, rawCardSchema) ||
          isAdultMarkedRecord(e) ||
          hiddenNodeIds.has(fromId) ||
          hiddenNodeIds.has(toId) ||
          hiddenAdultCardIds.has(fromId) ||
          hiddenAdultCardIds.has(toId)
        ) {
          return false;
        }
        return true;
      });
      context.relationshipGraph = {
        ...graphObj,
        nodes: visibleNodes,
        edges: visibleEdges,
      };
    }
  }

  if (Array.isArray(obj.episode_outlines)) {
    const visibleEpisodes = allowAdult
      ? obj.episode_outlines
      : obj.episode_outlines.filter((ep) => !isAdultMarkedRecord(ep));
    context.episodeOutlines = visibleEpisodes;
    // chapterNumber：本章 episode 的 index（外键真实查找，非数组位置——interface-contracts convention）。
    if (episodeId) {
      const outline = (visibleEpisodes as Array<Record<string, unknown>>).find(
        (e) => e && typeof e === 'object' && e.id === episodeId,
      );
      if (outline && typeof outline.index === 'number') context.chapterNumber = outline.index;
    }
  }
  if (obj.growth_curve !== undefined) context.growthCurve = obj.growth_curve;
  if (obj.pacing_curve !== undefined) context.pacingCurve = obj.pacing_curve;
  if (obj.emotion_curve !== undefined) context.emotionCurve = obj.emotion_curve;
  if (typeof obj.name === 'string' && obj.name.length > 0) context.novelTitle = obj.name;

  // fieldVersions：field_metadata 各 field 当前 version（prompt 规则 4「找不到用 0」——未记录的 field 不进
  // map，enforcePatchSafety 对未记录 field 不做版本锁，mirror 语义）。
  const fm = obj.field_metadata;
  if (fm && typeof fm === 'object' && !Array.isArray(fm)) {
    for (const [field, meta] of Object.entries(fm as Record<string, unknown>)) {
      if (!CREATIVE_SET.has(field)) continue;
      if (!meta || typeof meta !== 'object' || Array.isArray(meta)) continue;
      const version = (meta as { version?: unknown }).version;
      if (typeof version === 'number' && Number.isFinite(version)) {
        context.fieldVersions[field as CreativeFieldKey] = version;
      }
    }
  }

  if (rawCardSchemaObj) {
    context.cardSchema = sanitizeCardSchemaForTrack(rawCardSchemaObj, allowAdult);
  }

  try {
    const raw = await readFile(
      path.join(projectPath, '.closure', 'world', 'custom-tables.json'),
      'utf8',
    );
    const obj = JSON.parse(raw.charCodeAt(0) === BOM_CHAR_CODE ? raw.slice(1) : raw) as {
      tables?: unknown;
    };
    if (Array.isArray(obj?.tables) && obj.tables.length > 0) {
      const filteredTables = (obj.tables as Array<Record<string, unknown>>)
        .filter(
          (t) => allowAdult || (!isAdultMarkedRecord(t) && !isAdultOnlyAssetCard(t, rawCardSchema)),
        )
        .map((t) => {
          const cols = Array.isArray(t.columns)
            ? (t.columns as Array<Record<string, unknown>>).filter(
                (c) => allowAdult || !isAdultMarkedRecord(c),
              )
            : [];
          return {
            id: t.id,
            name: t.name,
            mode: t.mode,
            schema: projectTableSchemaShorthand({ columns: cols } as CustomWorldTableDef),
          };
        });
      if (filteredTables.length > 0) context.customWorldTables = filteredTables;
    }
  } catch {
    // 缺省无自定义世界系统表，正常跳过
  }

  return context;
}

export function createStorySyncNode(deps?: StorySyncNodeDeps): AgentNode {
  return {
    contract: STORY_SYNC_CONTRACT,
    async run(input: NodeRunInput): Promise<NodeResult> {
      const { run } = input;
      const draft = run.artifacts['draft.initial'] as DraftLike | undefined;

      if (!draft) {
        return {
          stateKey: 'story.sync',
          artifact: {
            runId: run.runId,
            chapterId: '',
            summary: 'skip: no draft.initial',
            patches: [],
          },
        };
      }

      if (deps?.llm?.generate) {
        const llmResult = await runLlmExtraction(deps, run.runId, draft, input);
        if (llmResult) return llmResult;
        // fall through → dispatcher（LLM 路径失败降级）
      }

      // Try LLM patches first（defensive：4.0 链段无上游产出 llmPatches，但保留 dispatcher 逻辑）
      const llmPatches = draft.llmPatches;
      if (Array.isArray(llmPatches) && llmPatches.length > 0) {
        const allWhitelisted = llmPatches.every((p: any) => p?.field && CREATIVE_SET.has(p.field));
        if (!allWhitelisted) {
          return rulesPath(run, draft);
        }

        // Use LLM patches, override generatedBy（freshness 版本源已移除——旧 foreshadow_registry.version 源随
        // 6.5 废弃；creative-field freshness 归各 handler/fieldSyncBridge，非 story-sync 职责）。
        const patches = llmPatches.map((p: any) => ({
          ...p,
          generatedBy: 'story-sync-agent',
        }));

        return {
          stateKey: 'story.sync',
          artifact: {
            runId: run.runId,
            chapterId: draft.chapterId ?? '',
            summary: `${patches.length} llm patches applied`,
            patches,
          },
        };
      }

      return rulesPath(run, draft);
    },
  };
}

async function runLlmExtraction(
  deps: StorySyncNodeDeps,
  runId: string,
  draft: DraftLike,
  input: NodeRunInput,
): Promise<NodeResult | null> {
  const llm = deps.llm;
  if (!llm) return null; // unreachable（caller 已守卫 generate 存在）；防御性早返
  const chapterId = draft.chapterId ?? '';
  const content = draft.text ?? draft.content ?? '';
  const episodeId = resolveEpisodeId(input.run.artifacts['chapter_brief_input']);
  const dualTrackPolicy = resolvePostWriteDualTrackPolicy({
    projectPath: deps.projectPath ?? input.run.projectPath,
    artifacts: input.run.artifacts,
    episodeId,
    chapterId,
  });
  if (dualTrackPolicy.shouldSkipPublicPostWrite) {
    return {
      stateKey: 'story.sync',
      artifact: {
        runId,
        chapterId,
        summary: 'Skipped story.sync for isolated_if_branch chapter',
        patches: [],
        skippedDualTrackPolicy: dualTrackPolicy.canonMemoryPolicy,
      },
    };
  }

  try {
    const allowAdult = resolveStorySyncAllowAdult(deps.projectPath, episodeId, {
      artifacts: input.run.artifacts,
    });
    const context = (await loadStorySyncContext(deps.projectPath, episodeId, {
      allowAdult,
      artifacts: input.run.artifacts,
    })) ?? { fieldVersions: {} };
    const blindSettings = await prepareBlindSettingDocsForStorySync(deps.projectPath, allowAdult);
    const messages = buildStorySyncMessages({
      runId,
      chapterId,
      // candidate 形态 mirror 旧链消费（content/chapterId）——prompt userPayload 原样透传给 LLM。
      candidate: { content, chapterId },
      context: {
        ...(context as unknown as Record<string, unknown>),
        ...(blindSettings.docs.length > 0 ? { settingDocs: blindSettings.docs } : {}),
      },
    });
    const userContent = messages
      .filter((m) => m.role !== 'system')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');
    const attemptMessageId = randomUUID();
    const result = await llm.generate(
      [{ id: randomUUID(), role: 'user', content: userContent, createdAt: Date.now() }],
      SYSTEM_PROMPT,
      [],
      llm.signal ?? new AbortController().signal,
      llm.modelRef || llm.thinking || llm.fallbacks?.length || llm.taskType || llm.onDelta
        ? {
            ...(llm.modelRef ? { modelRef: llm.modelRef } : {}),
            ...(llm.thinking ? { thinking: llm.thinking } : {}),
            ...(llm.fallbacks?.length ? { fallbacks: llm.fallbacks } : {}),
            // 09-12 usage-panel：taskType 透传（未标注不占位）。
            ...(llm.taskType ? { taskType: llm.taskType } : {}),
            ...(llm.onDelta
              ? {
                  onDelta: (d: GenerationDelta) => {
                    if (d.type === 'tool') return;
                    llm.onDelta!({ messageId: attemptMessageId, channel: d.type, delta: d.delta });
                  },
                }
              : {}),
          }
        : undefined,
    );

    const parsed = parseStorySyncResponse(result.content, {
      runId,
      chapterId,
      fieldVersions: context.fieldVersions,
    });
    if (!parsed.ok) {
      logger.warn(
        { runId, reason: parsed.reason },
        'story-sync: LLM parse failed → rules fallback (empty)',
      );
      return null;
    }
    let patches = parsed.payload.patches.filter((p) => p.field !== 'promise_registry');
    const dropped = parsed.payload.patches.length - patches.length;
    if (dropped > 0) {
      logger.warn({ runId, dropped }, 'story-sync: dropped promise_registry patches');
    }
    if (dualTrackPolicy.shouldSanitizePublicPostWrite) {
      patches = sanitizeStorySyncPatchesForFactsOnly(patches);
    }
    const verifiedSettingMd = verifyStorySyncSettingMdPatches(
      blindSettings,
      parsed.payload.settingMdPatches,
      parsed.payload.failedSettingMdPatches,
      { sanitizeForFactsOnly: dualTrackPolicy.shouldSanitizePublicPostWrite },
    );
    return {
      stateKey: 'story.sync',
      artifact: {
        runId,
        chapterId,
        summary: parsed.payload.summary,
        patches,
        ...(parsed.payload.evolutionStageHints?.length
          ? { evolutionStageHints: parsed.payload.evolutionStageHints }
          : {}),
        ...(parsed.payload.customTableSuggestions?.length
          ? { customTableSuggestions: parsed.payload.customTableSuggestions }
          : {}),
        ...(verifiedSettingMd.settingMdPatches.length > 0
          ? { settingMdPatches: verifiedSettingMd.settingMdPatches }
          : {}),
        ...(verifiedSettingMd.failedSettingMdPatches.length > 0
          ? { failedSettingMdPatches: verifiedSettingMd.failedSettingMdPatches }
          : {}),
      },
    };
  } catch (err) {
    if (isAbortError(err)) throw err;
    logger.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      'story-sync: LLM extraction failed → rules fallback (empty, chain continues)',
    );
    return null;
  }
}

function rulesPath(run: any, draft: DraftLike): NodeResult {
  const chapterId = draft.chapterId ?? '';
  const dualTrackPolicy = resolvePostWriteDualTrackPolicy({
    projectPath: run?.projectPath,
    artifacts: run?.artifacts,
    episodeId: resolveEpisodeId(run?.artifacts?.['chapter_brief_input']),
    chapterId,
  });
  if (dualTrackPolicy.shouldSkipPublicPostWrite) {
    return {
      stateKey: 'story.sync',
      artifact: {
        runId: run.runId,
        chapterId,
        summary: 'Skipped story.sync for isolated_if_branch chapter',
        patches: [],
        skippedDualTrackPolicy: dualTrackPolicy.canonMemoryPolicy,
      },
    };
  }
  const result = deriveStorySyncByRules({
    chapterId,
    content: draft.text ?? draft.content ?? '',
    chapterNumber: 0,
  });
  const patches = dualTrackPolicy.shouldSanitizePublicPostWrite
    ? sanitizeStorySyncPatchesForFactsOnly(result.patches)
    : result.patches;
  return {
    stateKey: 'story.sync',
    artifact: {
      runId: run.runId,
      chapterId,
      summary: `${patches.length} patches from rules`,
      patches,
    },
  };
}
