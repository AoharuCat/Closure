/**
 * Wave 1B · Unified Project Evolution Graph & Lightweight Director / ImageOp Service.
 *
 * 1. Fuses `StudioState.versions` (`assets/studio/workbench.json`) with SQLite
 *    `closure_visual_assets` + `closure_visual_derivations` + `closure_visual_asset_uses`
 *    and computes horizontal swimlane layouts & structured diffs via `@closure/novelai-core`.
 * 2. Provides direct lightweight single-dispatch runners for:
 *    - NovelAI Director tools (`bg-removal` 3 variants / 24 `emotion` / `lineart` / `sketch` / `colorize` / `declutter`)
 *    - Image ops (`outpaint` / `upscale` / `enhance`)
 *    with atomic disk writeback, SQLite registry indexing, and derivation-edge recording.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  computeStructuredVersionDiff,
  summarizeVersionDiff,
  type StructuredVersionDiff,
  type VersionDiffSnapshot,
} from '@closure/novelai-core/versionDiff';
import {
  layoutVersionTree,
  type VersionTreeLayoutResult,
  type VersionTreeNodeInput,
} from '@closure/novelai-core/versionTree';
import { DEFAULT_NSFW_TAGS, judgeNsfw } from '@closure/novelai-core/nsfw';
import type { WorkVersion } from '@closure/novelai-core/generation';
import {
  type EvolutionAdoptionBadge,
  type EvolutionBranchMutateInput,
  type EvolutionDiffInput,
  type EvolutionForkInput,
  type EvolutionGraphQuery,
  type MediaUseTarget,
  type VisualAssetRecord,
  type VisualContentRail,
  type VisualOperationProposal,
  type VisualProviderEngine,
} from '@closure/shared-contracts';
import { extractNovelAiStealthPng, parsePngTextChunks } from '@closure/shared-contracts/server';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { getDb } from '@closure/storage-engine/db';
import {
  bindVisualAssetUse,
  getVisualAsset,
  listAllVisualAssetUses,
  listVisualAssets,
  softDeleteVisualAsset,
  type VisualAssetUseRecord,
  type VisualDerivationEdge,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { registerSelfWriteViaPort as registerSelfWrite } from '@closure/shell-core/core/l4MediaPorts';
import { assertWithinProject, assertWritableSafePath } from '@closure/shell-core/core/pathGuard';
import { STUDIO_STATE_RELATIVE } from './store';
import type { VisualPipelineService } from './visualPipelineService';
export {
  runDirectorToolDirect,
  runImageOpDirect,
  type DirectVisualOpDeps,
} from './visualDirectOpRunner';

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
  readonly steps?: number | null;
  readonly cfgScale?: number | null;
  readonly sampler?: string | null;
  readonly model?: string | null;
  readonly engine?: string | null;
  readonly stylePackId?: string | null;
  readonly proposalId?: string | null;
  readonly operationKind?: string | null;
  readonly adoptionBadges: EvolutionAdoptionBadge[];
  readonly rail: VisualContentRail;
}

export interface ResolvedVisualAssetMetadata {
  readonly prompt: string;
  readonly negativePrompt: string;
  readonly steps: number | null;
  readonly cfgScale: number | null;
  readonly sampler: string | null;
  readonly model: string | null;
  readonly engine: string | null;
  readonly seed: number | null;
  readonly width: number;
  readonly height: number;
  readonly branchId: string | null;
  readonly branchName: string | null;
  readonly stylePackId: string | null;
  readonly proposalId: string | null;
  readonly operationKind: string | null;
  readonly label: string | null;
  readonly metadataOrigin: 'db' | 'png_text' | 'stealth_png' | 'none';
}

const MAX_FALLBACK_PNG_BYTES = 32 * 1024 * 1024;
const MAX_FALLBACK_PNG_INFLATE_BYTES = 4 * 1024 * 1024;
const MAX_STEALTH_DECODE_PIXELS = 4_194_304;
const MAX_STEALTH_RAW_INFLATE_BYTES = 24 * 1024 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function decodeRgba8PngSyncSafe(
  bytes: Buffer,
): { width: number; height: number; rgba: Uint8Array } | null {
  try {
    if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) return null;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    let interlace = 0;
    const idatChunks: Buffer[] = [];
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      const dataStart = offset + 8;
      const dataEnd = dataStart + length;
      if (dataEnd + 4 > bytes.length) break;
      if (type === 'IHDR' && length >= 13) {
        width = bytes.readUInt32BE(dataStart);
        height = bytes.readUInt32BE(dataStart + 4);
        bitDepth = bytes[dataStart + 8]!;
        colorType = bytes[dataStart + 9]!;
        interlace = bytes[dataStart + 12]!;
      } else if (type === 'IDAT') {
        idatChunks.push(bytes.subarray(dataStart, dataEnd));
      } else if (type === 'IEND') {
        break;
      }
      offset = dataEnd + 4;
    }
    if (
      width <= 0 ||
      height <= 0 ||
      width * height > MAX_STEALTH_DECODE_PIXELS ||
      bitDepth !== 8 ||
      colorType !== 6 ||
      interlace !== 0 ||
      idatChunks.length === 0
    ) {
      return null;
    }
    const raw = zlib.inflateSync(Buffer.concat(idatChunks), {
      maxOutputLength: MAX_STEALTH_RAW_INFLATE_BYTES,
    });
    const stride = width * 4;
    if (raw.length < height * (stride + 1)) return null;
    const rgba = new Uint8Array(height * stride);
    const paeth = (a: number, b: number, c: number): number => {
      const p = a + b - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - b);
      const pc = Math.abs(p - c);
      if (pa <= pb && pa <= pc) return a;
      return pb <= pc ? b : c;
    };
    for (let y = 0; y < height; y++) {
      const filter = raw[y * (stride + 1)]!;
      const srcRow = y * (stride + 1) + 1;
      const dstRow = y * stride;
      for (let x = 0; x < stride; x++) {
        const cur = raw[srcRow + x]!;
        const left = x >= 4 ? rgba[dstRow + x - 4]! : 0;
        const up = y > 0 ? rgba[dstRow - stride + x]! : 0;
        const upLeft = y > 0 && x >= 4 ? rgba[dstRow - stride + x - 4]! : 0;
        let val = cur;
        if (filter === 1) val = (cur + left) & 0xff;
        else if (filter === 2) val = (cur + up) & 0xff;
        else if (filter === 3) val = (cur + ((left + up) >> 1)) & 0xff;
        else if (filter === 4) val = (cur + paeth(left, up, upLeft)) & 0xff;
        else if (filter !== 0) return null;
        rgba[dstRow + x] = val;
      }
    }
    return { width, height, rgba };
  } catch {
    return null;
  }
}

function extractFallbackPromptFromPngFile(
  projectDir: string | undefined,
  relativePath: string,
  allowStealthDecode = true,
): {
  prompt?: string;
  negativePrompt?: string;
  steps?: number;
  cfgScale?: number;
  sampler?: string;
  model?: string;
  seed?: number;
  origin: 'png_text' | 'stealth_png';
} | null {
  if (!projectDir || !relativePath) return null;
  try {
    const abs = path.resolve(projectDir, relativePath);
    assertWithinProject(projectDir, abs);
    if (!fs.existsSync(abs)) return null;
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size < 24 || lst.size > MAX_FALLBACK_PNG_BYTES)
      return null;
    const bytes = fs.readFileSync(abs);
    if (!bytes.subarray(0, 8).equals(PNG_MAGIC)) return null;

    const decodeOpts = {
      inflateSync: (buf: Uint8Array) =>
        new Uint8Array(zlib.inflateSync(buf, { maxOutputLength: MAX_FALLBACK_PNG_INFLATE_BYTES })),
      gunzipSync: (buf: Uint8Array) =>
        new Uint8Array(zlib.gunzipSync(buf, { maxOutputLength: MAX_FALLBACK_PNG_INFLATE_BYTES })),
    };

    const parsed = parsePngTextChunks(bytes, decodeOpts);
    let normalized = parsed.normalized;
    let origin: 'png_text' | 'stealth_png' = 'png_text';

    const hasTextPrompt = Boolean(
      normalized?.prompt || normalized?.v4Prompt?.baseCaption || normalized?.description,
    );
    if (!hasTextPrompt && allowStealthDecode) {
      const decoded = decodeRgba8PngSyncSafe(bytes);
      if (decoded) {
        const stealth = extractNovelAiStealthPng(
          decoded.rgba,
          decoded.width,
          decoded.height,
          decodeOpts,
        );
        if (stealth.found && stealth.normalized) {
          normalized = stealth.normalized;
          origin = 'stealth_png';
        }
      }
    }

    if (!normalized) return null;
    const prompt =
      normalized.prompt?.trim() ||
      normalized.v4Prompt?.baseCaption?.trim() ||
      normalized.description?.trim() ||
      undefined;
    const negativePrompt =
      normalized.negativePrompt?.trim() ||
      normalized.v4NegativePrompt?.baseCaption?.trim() ||
      undefined;
    if (
      !prompt &&
      !negativePrompt &&
      normalized.seed === undefined &&
      normalized.steps === undefined
    ) {
      return null;
    }
    return {
      ...(prompt ? { prompt } : {}),
      ...(negativePrompt ? { negativePrompt } : {}),
      ...(typeof normalized.steps === 'number' && Number.isFinite(normalized.steps)
        ? { steps: normalized.steps }
        : {}),
      ...(typeof normalized.scale === 'number' && Number.isFinite(normalized.scale)
        ? { cfgScale: normalized.scale }
        : {}),
      ...(typeof normalized.sampler === 'string' && normalized.sampler.trim()
        ? { sampler: normalized.sampler.trim() }
        : {}),
      ...(typeof normalized.source === 'string' && normalized.source.trim()
        ? { model: normalized.source.trim() }
        : typeof normalized.software === 'string' && normalized.software.trim()
          ? { model: normalized.software.trim() }
          : {}),
      ...(typeof normalized.seed === 'number' && Number.isFinite(normalized.seed)
        ? { seed: normalized.seed }
        : {}),
      origin,
    };
  } catch {
    return null;
  }
}

/**
 * Resolves rich generation metadata for a visual asset from persisted SQLite `metadata_json`,
 * gracefully falling back (read-only, never throwing) to PNG tEXt/iTXt/zTXt or NovelAI Stealth
 * metadata for legacy assets that have no persisted `metadata_json`.
 */
export function resolveVisualAssetMetadata(
  asset: VisualAssetRecord,
  rawMeta?: Record<string, unknown> | null,
  projectDir?: string,
  options?: { readonly allowStealthDecode?: boolean },
): ResolvedVisualAssetMetadata {
  const meta = rawMeta ?? {};
  const dbPrompt =
    typeof meta.prompt === 'string' && meta.prompt.trim()
      ? meta.prompt.trim()
      : typeof meta.compiledPrompt === 'string' && meta.compiledPrompt.trim()
        ? meta.compiledPrompt.trim()
        : '';
  const dbNeg = typeof meta.negativePrompt === 'string' ? meta.negativePrompt.trim() : '';
  const dbSteps = typeof meta.steps === 'number' && Number.isFinite(meta.steps) ? meta.steps : null;
  const dbCfg =
    typeof meta.cfgScale === 'number' && Number.isFinite(meta.cfgScale)
      ? meta.cfgScale
      : typeof meta.scale === 'number' && Number.isFinite(meta.scale)
        ? meta.scale
        : null;
  const dbSampler =
    typeof meta.sampler === 'string' && meta.sampler.trim() ? meta.sampler.trim() : null;
  const dbModel = typeof meta.model === 'string' && meta.model.trim() ? meta.model.trim() : null;
  const dbEngine =
    typeof meta.engine === 'string' && meta.engine.trim() ? meta.engine.trim() : null;
  const dbSeed =
    typeof asset.seed === 'number' && Number.isFinite(asset.seed)
      ? asset.seed
      : typeof meta.seed === 'number' && Number.isFinite(meta.seed)
        ? meta.seed
        : null;

  const fallback = !dbPrompt
    ? extractFallbackPromptFromPngFile(
        projectDir,
        asset.relativePath,
        options?.allowStealthDecode ?? true,
      )
    : null;
  const prompt = dbPrompt || fallback?.prompt || '';
  const negativePrompt = dbNeg || fallback?.negativePrompt || '';
  const steps = dbSteps ?? fallback?.steps ?? null;
  const cfgScale = dbCfg ?? fallback?.cfgScale ?? null;
  const sampler = dbSampler ?? fallback?.sampler ?? null;
  const model = dbModel ?? fallback?.model ?? null;
  const seed = dbSeed ?? fallback?.seed ?? null;
  const branchId =
    typeof meta.branchId === 'string' && meta.branchId.trim() ? meta.branchId.trim() : null;
  const branchName =
    typeof meta.branchName === 'string' && meta.branchName.trim() ? meta.branchName.trim() : null;
  const stylePackId =
    asset.stylePackId ??
    (typeof meta.stylePackId === 'string' && meta.stylePackId.trim()
      ? meta.stylePackId.trim()
      : null);
  const proposalId =
    typeof meta.proposalId === 'string' && meta.proposalId.trim() ? meta.proposalId.trim() : null;
  const operationKind =
    typeof meta.operationKind === 'string' && meta.operationKind.trim()
      ? meta.operationKind.trim()
      : null;
  const label = typeof meta.label === 'string' && meta.label.trim() ? meta.label.trim() : null;

  const metadataOrigin: ResolvedVisualAssetMetadata['metadataOrigin'] = dbPrompt
    ? 'db'
    : fallback
      ? fallback.origin
      : Object.keys(meta).length > 0
        ? 'db'
        : 'none';

  return {
    prompt,
    negativePrompt,
    steps,
    cfgScale,
    sampler,
    model,
    engine: dbEngine,
    seed,
    width: asset.width,
    height: asset.height,
    branchId,
    branchName,
    stylePackId,
    proposalId,
    operationKind,
    label,
    metadataOrigin,
  };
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
  readonly edges: VisualDerivationEdge[];
  readonly layout: VersionTreeLayoutResult<EvolutionGraphNode>;
  readonly branches: EvolutionBranchSummary[];
}

interface RawStudioWorkbenchFile {
  versions?: WorkVersion[];
  [key: string]: unknown;
}

function isStudioVersionAdult(v: WorkVersion): boolean {
  const nsfw = v.project?.nsfw as { value?: boolean } | undefined;
  if (nsfw?.value === true) return true;
  const struct = v.project?.prompt_structure;
  if (struct) {
    try {
      if (judgeNsfw(struct, DEFAULT_NSFW_TAGS).value) return true;
    } catch {
      // Malformed structure: fall through to metadata check
    }
  }
  const rawPrompt = (v.project?.metadata?.prompt_raw ?? '').toLowerCase();
  if (/\b(?:nsfw|rating:explicit|explicit)\b/.test(rawPrompt)) return true;
  return false;
}

function readStudioWorkbenchSafe(
  projectDir?: string,
): { filePath: string; data: RawStudioWorkbenchFile } | null {
  if (!projectDir) return null;
  const filePath = path.resolve(projectDir, STUDIO_STATE_RELATIVE);
  try {
    assertWithinProject(projectDir, filePath);
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as RawStudioWorkbenchFile;
    if (!parsed || typeof parsed !== 'object') return null;
    return { filePath, data: parsed };
  } catch {
    return null;
  }
}

function readAssetMetaJsonMap(projectId: string): Map<string, Record<string, unknown>> {
  const map = new Map<string, Record<string, unknown>>();
  try {
    const db = getDb();
    const rows = db
      .prepare('SELECT asset_id, metadata_json FROM closure_visual_assets WHERE project_id = ?')
      .all(projectId) as Array<{ asset_id: string; metadata_json: string | null }>;
    for (const row of rows) {
      if (!row.metadata_json) continue;
      try {
        const parsed = JSON.parse(row.metadata_json) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          map.set(row.asset_id, parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore malformed JSON row
      }
    }
  } catch {
    // Isolated test without DB
  }
  return map;
}

function listAllDerivationEdges(projectId: string): VisualDerivationEdge[] {
  try {
    const db = getDb();
    const rows = db
      .prepare(
        'SELECT * FROM closure_visual_derivations WHERE project_id = ? ORDER BY created_at ASC',
      )
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      derivationId: String(row.derivation_id),
      projectId: String(row.project_id),
      parentAssetId: String(row.parent_asset_id),
      childAssetId: String(row.child_asset_id),
      derivationKind: String(row.derivation_kind) as VisualAssetRecord['derivationKind'],
      operationId: typeof row.operation_id === 'string' ? row.operation_id : null,
      paramsJson: typeof row.params_json === 'string' ? row.params_json : null,
      createdAt: String(row.created_at),
    }));
  } catch {
    return [];
  }
}

function mapUsesToBadges(
  uses: readonly VisualAssetUseRecord[],
): Map<string, EvolutionAdoptionBadge[]> {
  const map = new Map<string, Set<EvolutionAdoptionBadge>>();
  for (const use of uses) {
    const set = map.get(use.assetId) ?? new Set<EvolutionAdoptionBadge>();
    if (use.targetKind === 'project-cover' || use.targetKind === 'volume-cover') {
      set.add('cover');
    } else if (
      use.targetKind === 'character-avatar' ||
      use.targetKind === 'character-portrait' ||
      use.targetKind === 'character-identity-sheet' ||
      use.targetKind === 'character-stage-portrait' ||
      use.targetKind === 'character-disguise-portrait'
    ) {
      set.add('portrait');
    } else {
      set.add('scene');
    }
    map.set(use.assetId, set);
  }
  const out = new Map<string, EvolutionAdoptionBadge[]>();
  for (const [assetId, set] of map.entries()) out.set(assetId, [...set]);
  return out;
}

function extractTagsFromPrompt(prompt: string): string[] {
  return prompt
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 48);
}

/**
 * Builds the unified project-level single-image evolution graph fusing SQLite visual assets,
 * derivation edges, adoption badges (`cover`/`portrait`/`scene`), and Studio `workbench.json` versions.
 */
export function buildProjectEvolutionGraph(input: {
  query: EvolutionGraphQuery;
  projectDir?: string;
  allowAdult: boolean;
}): ProjectEvolutionGraphResult {
  const { query, projectDir, allowAdult } = input;
  const assets = listVisualAssets(query.projectId, {
    includeDeleted: false,
    allowedRail: allowAdult ? 'adult_only' : 'general',
    projectAdultRailEnabled: allowAdult,
    limit: 2000,
  });
  const assetIds = new Set(assets.map((a) => a.assetId));
  const rawEdges = listAllDerivationEdges(query.projectId).filter(
    (e) => assetIds.has(e.parentAssetId) && assetIds.has(e.childAssetId),
  );
  const parentFromEdge = new Map<string, VisualDerivationEdge>();
  for (const edge of rawEdges) {
    if (!parentFromEdge.has(edge.childAssetId)) parentFromEdge.set(edge.childAssetId, edge);
  }
  const metaMap = readAssetMetaJsonMap(query.projectId);
  const badgesByAsset = mapUsesToBadges(listAllVisualAssetUses(query.projectId));

  const nodes: EvolutionGraphNode[] = [];
  const existingIds = new Set<string>();

  for (const asset of assets) {
    const rawMeta = metaMap.get(asset.assetId) ?? {};
    // Batch graph listing uses lightweight PNG text-chunk fallback only (full RGBA Stealth decode stays on single-asset detail/fork)
    const resolved = resolveVisualAssetMetadata(asset, rawMeta, projectDir, {
      allowStealthDecode: false,
    });
    const edge = parentFromEdge.get(asset.assetId);
    const parentId =
      (asset.parentAssetId && assetIds.has(asset.parentAssetId) ? asset.parentAssetId : null) ??
      (edge && assetIds.has(edge.parentAssetId) ? edge.parentAssetId : null);
    const branchId = resolved.branchId ?? `branch:${parentId ? asset.assetId : 'main'}`;
    const branchName = resolved.branchName ?? (parentId ? `分支 ${asset.derivationKind}` : '主线');
    const prompt = resolved.prompt;
    const negativePrompt = resolved.negativePrompt;
    const badges = badgesByAsset.get(asset.assetId) ?? [];
    nodes.push({
      id: asset.assetId,
      parentId,
      source: 'asset',
      assetId: asset.assetId,
      relativePath: asset.relativePath,
      width: asset.width,
      height: asset.height,
      derivationKind: asset.derivationKind,
      seed: resolved.seed,
      branchId,
      branchName,
      label: resolved.label ?? path.basename(asset.relativePath),
      imageCount: 1,
      prompt,
      negativePrompt,
      ...(resolved.steps !== null ? { steps: resolved.steps } : {}),
      ...(resolved.cfgScale !== null ? { cfgScale: resolved.cfgScale } : {}),
      ...(resolved.sampler ? { sampler: resolved.sampler } : {}),
      ...(resolved.model ? { model: resolved.model } : {}),
      ...(resolved.engine ? { engine: resolved.engine } : {}),
      ...(resolved.stylePackId ? { stylePackId: resolved.stylePackId } : {}),
      ...(resolved.proposalId ? { proposalId: resolved.proposalId } : {}),
      ...(resolved.operationKind ? { operationKind: resolved.operationKind } : {}),
      tags: extractTagsFromPrompt(prompt),
      searchText: `${prompt} ${negativePrompt} ${branchName} ${asset.derivationKind}`,
      badges,
      adoptionBadges: badges,
      rail: asset.rail,
      createdAt: asset.createdAt,
    });
    existingIds.add(asset.assetId);
  }

  // Merge Studio workbench.json versions when present (avoiding duplicate IDs & enforcing dual-rail isolation)
  const blockedAdultAssetIds = !allowAdult
    ? new Set(
        listVisualAssets(query.projectId, {
          includeDeleted: true,
          allowedRail: 'adult_only',
          projectAdultRailEnabled: true,
          limit: 2000,
        })
          .filter((a) => a.rail === 'adult_only')
          .map((a) => a.assetId),
      )
    : new Set<string>();
  const studio = readStudioWorkbenchSafe(projectDir);
  if (studio?.data && Array.isArray(studio.data.versions)) {
    const visibleStudioIds = new Set<string>();
    for (const v of studio.data.versions) {
      if (!v?.id || existingIds.has(v.id) || blockedAdultAssetIds.has(v.id)) continue;
      const adult = isStudioVersionAdult(v);
      if (adult && !allowAdult) continue;
      visibleStudioIds.add(v.id);
    }
    for (const v of studio.data.versions) {
      if (!v?.id || existingIds.has(v.id) || blockedAdultAssetIds.has(v.id)) continue;
      const adult = isStudioVersionAdult(v);
      if (adult && !allowAdult) continue;
      const prompt = v.project?.metadata?.prompt_raw ?? '';
      const negativePrompt = v.project?.metadata?.negative_prompt ?? '';
      nodes.push({
        id: v.id,
        parentId:
          v.parentId && (existingIds.has(v.parentId) || visibleStudioIds.has(v.parentId))
            ? v.parentId
            : null,
        source: 'studio_version',
        versionId: v.id,
        width: v.project?.metadata?.width ?? 0,
        height: v.project?.metadata?.height ?? 0,
        derivationKind: v.operation?.kind ?? 'variant',
        branchId: v.branchId || 'main',
        branchName: v.branchName || `版本 #${v.number}`,
        label: `v${v.number} · ${v.branchName || '主线'}`,
        imageCount: Array.isArray(v.images) ? v.images.filter((img) => !img.deleted).length : 0,
        prompt,
        negativePrompt,
        tags: extractTagsFromPrompt(prompt),
        searchText: `${prompt} ${negativePrompt} ${v.branchName || ''} ${v.operation?.kind ?? ''}`,
        badges: [],
        adoptionBadges: [],
        rail: adult ? 'adult_only' : 'general',
        createdAt: v.createdAt,
      });
      existingIds.add(v.id);
    }
  }

  // Sort chronologically so roots & older branches stay deterministic
  nodes.sort(
    (a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id),
  );

  const layout = layoutVersionTree(nodes, {
    activeNodeId: query.activeNodeId ?? null,
    collapsedIds: query.collapsedIds,
    searchQuery: query.searchQuery ?? null,
    keepAncestorsOnSearch: query.keepAncestorsOnSearch,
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
        branchName: node.branchName ?? '主线',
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

  return { projectId: query.projectId, nodes, edges: rawEdges, layout, branches };
}

export interface EvolutionForkInheritedPayload {
  readonly parentAssetId: string | null;
  readonly branchId: string;
  readonly branchName: string;
  readonly prompt: string;
  readonly negativePrompt: string;
  readonly seed: number | null;
  readonly steps: number | null;
  readonly cfgScale: number | null;
  readonly sampler: string | null;
  readonly width: number;
  readonly height: number;
  readonly engine: VisualProviderEngine;
  readonly model: string | null;
  readonly stylePackId: string | null;
}

export function forkEvolutionNode(input: {
  req: EvolutionForkInput;
  projectDir?: string;
  allowAdult: boolean;
  pipeline?: VisualPipelineService;
}): {
  branchId: string;
  branchName: string;
  parentNodeId: string;
  parentAssetId: string | null;
  prompt: string;
  negativePrompt: string;
  seed: number | null;
  steps: number | null;
  cfgScale: number | null;
  sampler: string | null;
  width: number;
  height: number;
  engine: VisualProviderEngine;
  model: string | null;
  stylePackId: string | null;
  inherited: EvolutionForkInheritedPayload;
  proposal?: VisualOperationProposal;
} {
  const { req, projectDir, allowAdult, pipeline } = input;
  const parentAsset = getVisualAsset(req.projectId, req.parentNodeId);
  if (parentAsset?.rail === 'adult_only' && !allowAdult) {
    throw new Error(
      'VISUAL_EVOLUTION_ADULT_RAIL_FORBIDDEN: 全龄轨道下禁止从 adult_only 节点分叉演化。',
    );
  }
  const studioParent = !parentAsset
    ? readStudioWorkbenchSafe(projectDir)?.data.versions?.find((v) => v.id === req.parentNodeId)
    : undefined;
  const parentIsAdult =
    parentAsset?.rail === 'adult_only' ||
    Boolean(studioParent && isStudioVersionAdult(studioParent));
  if (parentIsAdult && !allowAdult) {
    throw new Error(
      'VISUAL_EVOLUTION_ADULT_RAIL_FORBIDDEN: 全龄轨道下禁止从 adult_only 节点分叉演化。',
    );
  }
  const branchId = `branch-${randomUUID()}`;
  const branchName = req.branchName ?? `分支 ${new Date().toISOString().slice(11, 19)}`;

  const parentMeta = parentAsset
    ? resolveVisualAssetMetadata(
        parentAsset,
        readAssetMetaJsonMap(req.projectId).get(parentAsset.assetId) ?? {},
        projectDir,
      )
    : null;
  const studioMeta = studioParent?.project?.metadata;
  const studioMetaRec = (studioMeta ?? {}) as Record<string, unknown>;
  const resolvedPrompt =
    req.prompt ??
    parentMeta?.prompt ??
    (typeof studioMeta?.prompt_raw === 'string' ? studioMeta.prompt_raw : '');
  const resolvedNegativePrompt =
    req.negativePrompt ??
    parentMeta?.negativePrompt ??
    (typeof studioMeta?.negative_prompt === 'string' ? studioMeta.negative_prompt : '');
  const resolvedSeed =
    req.seed ??
    parentMeta?.seed ??
    (typeof studioMetaRec.seed === 'number' && Number.isFinite(studioMetaRec.seed)
      ? studioMetaRec.seed
      : null);
  const resolvedSteps =
    req.steps ??
    parentMeta?.steps ??
    (typeof studioMetaRec.steps === 'number' && Number.isFinite(studioMetaRec.steps)
      ? studioMetaRec.steps
      : null);
  const resolvedCfgScale =
    req.cfgScale ??
    parentMeta?.cfgScale ??
    (typeof studioMetaRec.scale === 'number' && Number.isFinite(studioMetaRec.scale)
      ? studioMetaRec.scale
      : null);
  const resolvedSampler =
    req.sampler ??
    parentMeta?.sampler ??
    (typeof studioMetaRec.sampler === 'string' && studioMetaRec.sampler.trim()
      ? studioMetaRec.sampler.trim()
      : null);
  const rawWidth =
    req.width ??
    parentAsset?.width ??
    (typeof studioMeta?.width === 'number' && studioMeta.width > 0 ? studioMeta.width : 832);
  const rawHeight =
    req.height ??
    parentAsset?.height ??
    (typeof studioMeta?.height === 'number' && studioMeta.height > 0 ? studioMeta.height : 1216);
  const safeW = Math.max(64, Math.min(4096, Math.round(rawWidth / 64) * 64));
  const safeH = Math.max(64, Math.min(4096, Math.round(rawHeight / 64) * 64));
  const resolvedEngine = (req.engine ??
    parentMeta?.engine ??
    'novelai_v5_full') as VisualProviderEngine;
  const resolvedModel =
    parentMeta?.model ??
    (typeof studioMetaRec.model === 'string' && studioMetaRec.model.trim()
      ? studioMetaRec.model.trim()
      : null);
  const resolvedStylePackId = parentMeta?.stylePackId ?? parentAsset?.stylePackId ?? null;
  const parentAssetId = parentAsset?.assetId ?? null;

  const inherited: EvolutionForkInheritedPayload = {
    parentAssetId,
    branchId,
    branchName,
    prompt: resolvedPrompt,
    negativePrompt: resolvedNegativePrompt,
    seed: resolvedSeed,
    steps: resolvedSteps,
    cfgScale: resolvedCfgScale,
    sampler: resolvedSampler,
    width: safeW,
    height: safeH,
    engine: resolvedEngine,
    model: resolvedModel,
    stylePackId: resolvedStylePackId,
  };

  let proposal: VisualOperationProposal | undefined;
  if (req.createProposal && pipeline) {
    const opKind =
      req.derivationKind === 'img2img' || req.derivationKind === 'lighting_variant'
        ? 'img2img'
        : req.derivationKind === 'inpaint'
          ? 'inpaint'
          : 'generate';
    proposal = pipeline.proposeOperation({
      projectId: req.projectId,
      operationKind: opKind,
      engine: resolvedEngine,
      sourceOrigin: 'author_ui',
      title: `分叉演化 · ${branchName}`,
      targetSubjectKind: 'project',
      targetSubjectId: req.projectId,
      targetSlot: branchId,
      sampleCount: req.sampleCount ?? 1,
      maxImages: Math.max(req.sampleCount ?? 1, 16),
      estimatedAnlas: 0,
      stopAnlas: req.stopAnlas ?? 0,
      opusFreeEligible: false,
      width: safeW,
      height: safeH,
      ...(resolvedPrompt ? { compiledPrompt: resolvedPrompt } : {}),
      ...(resolvedNegativePrompt ? { negativePrompt: resolvedNegativePrompt } : {}),
      ...(resolvedSteps !== null ? { steps: resolvedSteps } : {}),
      ...(resolvedCfgScale !== null ? { cfgScale: resolvedCfgScale } : {}),
      ...(resolvedSampler ? { sampler: resolvedSampler } : {}),
      ...(resolvedSeed !== null ? { seed: resolvedSeed } : {}),
      ...(resolvedStylePackId ? { stylePackId: resolvedStylePackId } : {}),
      ...(parentAssetId && opKind === 'img2img' ? { sourceAssetId: parentAssetId } : {}),
      ...(parentAssetId ? { parentAssetId } : {}),
      branchId,
      branchName,
      ...(req.preciseReferences ? { preciseReferences: req.preciseReferences } : {}),
      ...(parentIsAdult ? { ratingScope: 'adult_only' } : {}),
    });
  }

  return {
    branchId,
    branchName,
    parentNodeId: req.parentNodeId,
    parentAssetId,
    prompt: resolvedPrompt,
    negativePrompt: resolvedNegativePrompt,
    seed: resolvedSeed,
    steps: resolvedSteps,
    cfgScale: resolvedCfgScale,
    sampler: resolvedSampler,
    width: safeW,
    height: safeH,
    engine: resolvedEngine,
    model: resolvedModel,
    stylePackId: resolvedStylePackId,
    inherited,
    ...(proposal ? { proposal } : {}),
  };
}

export function mutateEvolutionBranch(input: {
  req: EvolutionBranchMutateInput;
  projectDir?: string;
  allowAdult: boolean;
}): {
  ok: true;
  action: EvolutionBranchMutateInput['action'];
  affectedCount: number;
  adultOnly: boolean;
  detail?: unknown;
} {
  const { req, projectDir, allowAdult } = input;
  const db = getDb();

  if (req.action === 'adopt') {
    const asset = getVisualAsset(req.projectId, req.assetId);
    if (!asset || asset.deletedAt !== null) {
      throw new Error(`VISUAL_EVOLUTION_ASSET_NOT_FOUND: 视觉资产不存在或已删除：${req.assetId}`);
    }
    if (asset.rail === 'adult_only' && !allowAdult) {
      throw new Error(
        'VISUAL_EVOLUTION_ADULT_RAIL_FORBIDDEN: 全龄轨道下禁止采纳 adult_only 资产。',
      );
    }
    const subjectId = req.subjectId ?? req.projectId;
    const target: MediaUseTarget =
      req.badge === 'cover'
        ? { kind: 'project-cover', subjectId, slot: 'cover' }
        : req.badge === 'portrait'
          ? { kind: 'character-portrait', subjectId, slot: 'portrait' }
          : {
              kind: 'scene-illustration',
              subjectId,
              slot: req.slot ?? `scene-${req.assetId.slice(0, 12)}`,
            };
    const use = bindVisualAssetUse({ projectId: req.projectId, assetId: req.assetId, target });
    return {
      ok: true,
      action: 'adopt',
      affectedCount: 1,
      adultOnly: asset.rail === 'adult_only',
      detail: { use, badge: req.badge },
    };
  }

  let affectedCount = 0;
  let touchedAdult = false;
  const now = new Date().toISOString();
  const metaMap = readAssetMetaJsonMap(req.projectId);
  const assets = listVisualAssets(req.projectId, {
    includeDeleted: false,
    allowedRail: allowAdult ? 'adult_only' : 'general',
    projectAdultRailEnabled: allowAdult,
    limit: 2000,
  });

  const isStudioVersionBlockedOrAdult = (v: WorkVersion): boolean => {
    if (isStudioVersionAdult(v)) return true;
    const matchedAsset = getVisualAsset(req.projectId, v.id);
    return matchedAsset?.rail === 'adult_only';
  };

  if (req.action === 'rename') {
    for (const asset of assets) {
      const meta = metaMap.get(asset.assetId) ?? {};
      if (meta.branchId === req.branchId || `branch:${asset.assetId}` === req.branchId) {
        const nextMeta = { ...meta, branchId: req.branchId, branchName: req.name };
        db.prepare(
          'UPDATE closure_visual_assets SET metadata_json = ?, updated_at = ? WHERE project_id = ? AND asset_id = ?',
        ).run(JSON.stringify(nextMeta), now, req.projectId, asset.assetId);
        affectedCount += 1;
        if (asset.rail === 'adult_only') touchedAdult = true;
      }
    }
    const studio = readStudioWorkbenchSafe(projectDir);
    if (studio && Array.isArray(studio.data.versions)) {
      let studioChanged = false;
      for (const v of studio.data.versions) {
        if (v.branchId === req.branchId) {
          const isAdult = isStudioVersionBlockedOrAdult(v);
          if (isAdult && !allowAdult) continue;
          v.branchName = req.name;
          studioChanged = true;
          affectedCount += 1;
          if (isAdult) touchedAdult = true;
        }
      }
      if (studioChanged) {
        assertWritableSafePath(studio.filePath);
        registerSelfWrite(studio.filePath);
        atomicWriteFileSync(studio.filePath, JSON.stringify(studio.data), 'utf8');
      }
    }
    return {
      ok: true,
      action: 'rename',
      affectedCount,
      adultOnly: touchedAdult,
      detail: { branchId: req.branchId, name: req.name },
    };
  }

  // delete branch (soft-delete matching assets + prune Studio versions on that branch)
  for (const asset of assets) {
    const meta = metaMap.get(asset.assetId) ?? {};
    if (meta.branchId === req.branchId || `branch:${asset.assetId}` === req.branchId) {
      if (softDeleteVisualAsset(req.projectId, asset.assetId, now)) {
        affectedCount += 1;
        if (asset.rail === 'adult_only') touchedAdult = true;
      }
    }
  }
  const studio = readStudioWorkbenchSafe(projectDir);
  if (studio && Array.isArray(studio.data.versions)) {
    let removed = 0;
    studio.data.versions = studio.data.versions.filter((v) => {
      if (v.branchId !== req.branchId) return true;
      const isAdult = isStudioVersionBlockedOrAdult(v);
      if (isAdult && !allowAdult) return true;
      removed += 1;
      if (isAdult) touchedAdult = true;
      return false;
    });
    if (removed > 0) {
      assertWritableSafePath(studio.filePath);
      registerSelfWrite(studio.filePath);
      atomicWriteFileSync(studio.filePath, JSON.stringify(studio.data), 'utf8');
      affectedCount += removed;
    }
  }
  return {
    ok: true,
    action: 'delete',
    affectedCount,
    adultOnly: touchedAdult,
    detail: { branchId: req.branchId },
  };
}

function buildSnapshotForNode(
  projectId: string,
  nodeId: string,
  allowAdult: boolean,
  projectDir?: string,
): VersionDiffSnapshot | null {
  const asset = getVisualAsset(projectId, nodeId);
  if (asset) {
    if (asset.rail === 'adult_only' && !allowAdult) {
      return null;
    }
    const rawMeta = readAssetMetaJsonMap(projectId).get(asset.assetId) ?? {};
    const resolved = resolveVisualAssetMetadata(asset, rawMeta, projectDir);
    return {
      prompt: resolved.prompt,
      negativePrompt: resolved.negativePrompt,
      width: asset.width,
      height: asset.height,
      steps: resolved.steps,
      cfgScale: resolved.cfgScale,
      sampler: resolved.sampler,
      model: resolved.model,
      seed: resolved.seed,
      operationKind: asset.derivationKind,
      ...(Array.isArray(rawMeta.preciseReferences)
        ? { preciseReferences: rawMeta.preciseReferences }
        : {}),
    };
  }
  const studio = readStudioWorkbenchSafe(projectDir);
  const ver = studio?.data.versions?.find((v) => v.id === nodeId);
  if (ver?.project) {
    if (isStudioVersionAdult(ver) && !allowAdult) {
      return null;
    }
    return { project: ver.project, operationKind: ver.operation?.kind ?? 'generate' };
  }
  return null;
}

export function diffEvolutionNodes(input: {
  req: EvolutionDiffInput;
  projectDir?: string;
  allowAdult: boolean;
}): { beforeNodeId: string; afterNodeId: string; diff: StructuredVersionDiff; summary: string } {
  const before = buildSnapshotForNode(
    input.req.projectId,
    input.req.beforeNodeId,
    input.allowAdult,
    input.projectDir,
  );
  const after = buildSnapshotForNode(
    input.req.projectId,
    input.req.afterNodeId,
    input.allowAdult,
    input.projectDir,
  );
  if (!before || !after) {
    throw new Error('VISUAL_EVOLUTION_DIFF_NODE_NOT_FOUND: 指定的对比版本节点不存在或不可访问。');
  }
  const diff = computeStructuredVersionDiff(before, after);
  return {
    beforeNodeId: input.req.beforeNodeId,
    afterNodeId: input.req.afterNodeId,
    diff,
    summary: summarizeVersionDiff(diff),
  };
}
