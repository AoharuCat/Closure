/**
 * Typed renderer bridge for Wave 1B / C-tier Visual Studio IPCs (`window.closureDesktop.visualStudio.*`)
 * plus pure local fallback helpers powered directly by `@closure/novelai-core`.
 */
import {
  layoutVersionTree,
  type VersionTreeLayoutResult,
  type VersionTreeNodeInput,
} from '@closure/novelai-core/versionTree';
import {
  computeStructuredVersionDiff,
  summarizeVersionDiff,
  type StructuredVersionDiff,
  type VersionDiffSnapshot,
} from '@closure/novelai-core/versionDiff';
import type {
  DirectorToolRunInput,
  EvolutionAdoptionBadge,
  EvolutionBranchMutateInput,
  EvolutionDiffInput,
  EvolutionForkInput,
  EvolutionGraphQuery,
  FullPromptPresetRecord,
  ImageOpRunInput,
  PromptBlockRecord,
  PromptPresetsMutateInput,
  QueueBatchControlInput,
  VisualAssetRecord,
  VisualContentRail,
  VisualOperationProposal,
  VisualPipelineJob,
} from '@closure/shared-contracts';
import type { VisualStudioApiResult } from '../../../../shared/api/visualStudioApi';
import { readVisualAssetMetadataRecord } from './visualStudioWave6Helpers';
import { getDesktopBridge } from '../../../../shared/api/callDesktop';

export interface EvolutionGraphNode extends VersionTreeNodeInput {
  readonly source: 'asset' | 'studio_version';
  readonly assetId?: string;
  readonly versionId?: string;
  readonly relativePath?: string;
  readonly width?: number;
  readonly height?: number;
  readonly derivationKind?: string;
  readonly seed?: number | null;
  readonly prompt?: string;
  readonly negativePrompt?: string;
  readonly adoptionBadges: EvolutionAdoptionBadge[];
  readonly rail: VisualContentRail;
  readonly favorite?: boolean;
}

export interface EvolutionBranchSummary {
  readonly branchId: string;
  readonly branchName: string;
  readonly nodeCount: number;
  readonly rootNodeId: string;
}

export interface ProjectEvolutionGraphResult {
  readonly projectId: string;
  readonly nodes: EvolutionGraphNode[];
  readonly edges: ReadonlyArray<{
    readonly derivationId: string;
    readonly parentAssetId: string;
    readonly childAssetId: string;
    readonly derivationKind: string;
  }>;
  readonly layout: VersionTreeLayoutResult<EvolutionGraphNode>;
  readonly branches: EvolutionBranchSummary[];
}

export interface EvolutionForkResult {
  readonly branchId: string;
  readonly branchName: string;
  readonly parentNodeId: string;
  readonly proposal?: VisualOperationProposal;
}

export interface EvolutionBranchMutateResult {
  readonly ok: boolean;
  readonly action: EvolutionBranchMutateInput['action'];
  readonly affectedCount: number;
  readonly detail?: unknown;
}

export interface EvolutionDiffResult {
  readonly beforeNodeId: string;
  readonly afterNodeId: string;
  readonly diff: StructuredVersionDiff;
  readonly summary: string;
}

export interface DirectorToolRunResult {
  readonly ok: boolean;
  readonly tool: DirectorToolRunInput['tool'];
  readonly assets: VisualAssetRecord[];
}

export interface ImageOpRunResult {
  readonly ok: boolean;
  readonly operation: ImageOpRunInput['operation'];
  readonly assets: VisualAssetRecord[];
}

export interface QueueBatchStatusResult {
  readonly projectId?: string;
  readonly paused?: boolean;
  readonly queuePaused?: boolean;
  readonly pausedCount?: number;
  readonly queuedCount?: number;
  readonly runningCount?: number;
  readonly jobs?: VisualPipelineJob[];
}

export interface PromptPresetsListResult {
  readonly blocks: PromptBlockRecord[];
  readonly presets: FullPromptPresetRecord[];
  readonly projectBlocks: PromptBlockRecord[];
  readonly globalBlocks: PromptBlockRecord[];
  readonly projectPresets: FullPromptPresetRecord[];
  readonly globalPresets: FullPromptPresetRecord[];
}

interface EvolutionPreloadMethods {
  evolutionGraph?: (input: unknown) => Promise<unknown>;
  evolutionFork?: (input: unknown) => Promise<unknown>;
  evolutionBranchMutate?: (input: unknown) => Promise<unknown>;
  evolutionDiff?: (input: unknown) => Promise<unknown>;
  directorToolRun?: (input: unknown) => Promise<unknown>;
  imageOpRun?: (input: unknown) => Promise<unknown>;
  queueEnqueuePaused?: (input: unknown) => Promise<unknown>;
  queueBatchControl?: (input: unknown) => Promise<unknown>;
  promptPresetsList?: (input?: unknown) => Promise<unknown>;
  promptPresetsMutate?: (input: unknown) => Promise<unknown>;
}

function readBridge(): EvolutionPreloadMethods | undefined {
  if (typeof window === 'undefined') return undefined;
  return (getDesktopBridge() as { visualStudio?: EvolutionPreloadMethods } | undefined)
    ?.visualStudio;
}

async function callMethod<T>(
  method: keyof EvolutionPreloadMethods,
  payload?: unknown,
): Promise<VisualStudioApiResult<T>> {
  const fn = readBridge()?.[method] as ((arg?: unknown) => Promise<unknown>) | undefined;
  if (typeof fn !== 'function') {
    return {
      ok: false,
      error: `desktop visualStudio bridge unavailable: ${String(method)}`,
      unavailable: true,
    };
  }
  try {
    const data = (payload === undefined ? await fn() : await fn(payload)) as T;
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export const studioEvolutionBridge = {
  evolutionGraph: (input: EvolutionGraphQuery) =>
    callMethod<ProjectEvolutionGraphResult>('evolutionGraph', input),
  evolutionFork: (input: EvolutionForkInput) =>
    callMethod<EvolutionForkResult>('evolutionFork', input),
  evolutionBranchMutate: (input: EvolutionBranchMutateInput) =>
    callMethod<EvolutionBranchMutateResult>('evolutionBranchMutate', input),
  evolutionDiff: (input: EvolutionDiffInput) =>
    callMethod<EvolutionDiffResult>('evolutionDiff', input),
  directorToolRun: (input: DirectorToolRunInput) =>
    callMethod<DirectorToolRunResult>('directorToolRun', input),
  imageOpRun: (input: ImageOpRunInput) => callMethod<ImageOpRunResult>('imageOpRun', input),
  queueEnqueuePaused: (input: {
    proposalId: string;
    authorActionId: string;
    projectPath?: string;
    stopAnlas?: number;
    initialAnlas?: number | null;
  }) => callMethod<VisualPipelineJob>('queueEnqueuePaused', input),
  queueBatchControl: (input: QueueBatchControlInput) =>
    callMethod<QueueBatchStatusResult>('queueBatchControl', input),
  promptPresetsList: (input?: { projectId?: string; projectPath?: string }) =>
    callMethod<PromptPresetsListResult>('promptPresetsList', input),
  promptPresetsMutate: (input: PromptPresetsMutateInput) =>
    callMethod<{
      ok: boolean;
      block?: PromptBlockRecord;
      preset?: FullPromptPresetRecord;
      deleted?: boolean;
    }>('promptPresetsMutate', input),
};

function basenameShort(relPath: string): string {
  const parts = relPath.split(/[/\\]/);
  return parts[parts.length - 1] || relPath;
}

/**
 * Pure local fallback graph built from `visualAssets` in Zustand when the Electron IPC
 * is unavailable (e.g. unit tests or before main process sync completes).
 */
export function buildLocalEvolutionGraphFromAssets(input: {
  projectId: string;
  assets: readonly VisualAssetRecord[];
  activeNodeId?: string | null;
  collapsedIds?: readonly string[];
  searchQuery?: string;
  mainBranchLabel: string;
}): ProjectEvolutionGraphResult {
  const active = input.assets.filter((a) => a.deletedAt === null);
  const byId = new Set(active.map((a) => a.assetId));
  const nodes: EvolutionGraphNode[] = active
    .slice()
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.assetId.localeCompare(b.assetId))
    .map((asset) => {
      const meta = readVisualAssetMetadataRecord(asset);
      const parentId =
        asset.parentAssetId && byId.has(asset.parentAssetId) ? asset.parentAssetId : null;
      const branchId =
        typeof meta.branchId === 'string' && meta.branchId.trim()
          ? meta.branchId.trim()
          : parentId
            ? `branch:${asset.assetId}`
            : 'main';
      const branchName =
        typeof meta.branchName === 'string' && meta.branchName.trim()
          ? meta.branchName.trim()
          : input.mainBranchLabel;
      const prompt = typeof meta.prompt === 'string' ? meta.prompt : '';
      const negativePrompt = typeof meta.negativePrompt === 'string' ? meta.negativePrompt : '';
      const tags = prompt
        .split(/[,\n]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 36);
      return {
        id: asset.assetId,
        parentId,
        source: 'asset',
        assetId: asset.assetId,
        relativePath: asset.relativePath,
        width: asset.width,
        height: asset.height,
        derivationKind: asset.derivationKind,
        seed: asset.seed,
        branchId,
        branchName,
        label:
          typeof meta.label === 'string' && meta.label.trim()
            ? meta.label.trim()
            : basenameShort(asset.relativePath),
        imageCount: 1,
        prompt,
        negativePrompt,
        tags,
        searchText: `${prompt} ${negativePrompt} ${branchName} ${asset.derivationKind}`,
        badges: [],
        adoptionBadges: [],
        rail: asset.rail,
        favorite: Boolean(asset.favorite),
        createdAt: asset.createdAt,
      };
    });

  const layout = layoutVersionTree(nodes, {
    activeNodeId: input.activeNodeId ?? nodes[nodes.length - 1]?.id ?? null,
    collapsedIds: input.collapsedIds,
    searchQuery: input.searchQuery ?? null,
  });

  const branchMap = new Map<
    string,
    { branchName: string; nodeCount: number; rootNodeId: string }
  >();
  for (const node of nodes) {
    const bid = node.branchId ?? 'main';
    const cur = branchMap.get(bid);
    if (!cur) {
      branchMap.set(bid, {
        branchName: node.branchName ?? input.mainBranchLabel,
        nodeCount: 1,
        rootNodeId: node.id,
      });
    } else {
      cur.nodeCount += 1;
    }
  }
  const branches: EvolutionBranchSummary[] = [...branchMap.entries()].map(([branchId, info]) => ({
    branchId,
    branchName: info.branchName,
    nodeCount: info.nodeCount,
    rootNodeId: info.rootNodeId,
  }));

  return {
    projectId: input.projectId,
    nodes,
    edges: [],
    layout,
    branches,
  };
}

export function nodeToDiffSnapshot(
  node: EvolutionGraphNode | null | undefined,
): VersionDiffSnapshot {
  if (!node) return {};
  return {
    prompt: node.prompt ?? '',
    negativePrompt: node.negativePrompt ?? '',
    width: node.width ?? 0,
    height: node.height ?? 0,
    seed: node.seed ?? null,
    operationKind: node.derivationKind ?? 'generate',
  };
}

export function computeLocalNodeDiff(
  before: EvolutionGraphNode | null | undefined,
  after: EvolutionGraphNode | null | undefined,
): { diff: StructuredVersionDiff; summary: string } {
  const diff = computeStructuredVersionDiff(nodeToDiffSnapshot(before), nodeToDiffSnapshot(after));
  return { diff, summary: summarizeVersionDiff(diff) };
}
