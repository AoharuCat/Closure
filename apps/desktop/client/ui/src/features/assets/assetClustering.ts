import type { AssetRecord, VisualAssetRecord } from '@closure/shared-contracts';

/**
 * Unified visual asset model combining SQLite `closure_visual_assets` registry fields
 * with legacy directory/project_assets metadata for seamless backward compatibility.
 */
export interface UnifiedVisualAsset extends AssetRecord {
  readonly absolutePath: string;
  readonly registryRecord?: VisualAssetRecord;
  readonly sha256?: string;
  readonly mimeType?: VisualAssetRecord['mimeType'];
  readonly byteLength?: number;
  readonly width?: number;
  readonly height?: number;
  readonly originKind?: VisualAssetRecord['originKind'];
  readonly parentAssetId?: string | null;
  readonly derivationKind?: VisualAssetRecord['derivationKind'];
  readonly recipeId?: string | null;
  readonly stylePackId?: string | null;
  readonly promptFingerprint?: string | null;
  readonly rail?: VisualAssetRecord['rail'];
  readonly blurOverride?: VisualAssetRecord['blurOverride'];
  readonly metadataSource?: VisualAssetRecord['metadataSource'];
  readonly seed?: number | null;
  /** Optional prompt text extracted from summary / fingerprint / metadata for similarity clustering. */
  readonly promptText?: string;
  readonly negativePromptText?: string;
  /** Backlink reference count (when available from registry or cover/atlas signals). */
  readonly backlinkCount?: number;
}

export type AssetGroupingMode = 'folder' | 'similar' | 'origin' | 'style' | 'flat';

export const JACCARD_SIMILARITY_MIN = 70;
export const JACCARD_SIMILARITY_MAX = 95;
export const JACCARD_SIMILARITY_DEFAULT = 85;

/**
 * Category similarity weights aligned with NovelAI Prompt Studio (`galleryGrouping.js`):
 * Artist/Era (2.4x), Style/Quality (2.0x), Composition (1.7x), Environment (1.35x), etc.
 */
export const CATEGORY_SIMILARITY_WEIGHTS = {
  artist_era: 2.4,
  style_quality: 2.0,
  composition: 1.7,
  environment: 1.35,
  unsorted: 1.2,
  clothing: 1.05,
  action: 0.9,
  body: 0.85,
  identity: 0.75,
  subject: 0.45,
} as const;

export interface WeightedPromptPayload {
  readonly positive: Map<string, number>;
  readonly negative: Map<string, number>;
  readonly exactFingerprint: string;
}

export interface AssetClusterGroup {
  readonly key: string;
  readonly title: string;
  readonly items: UnifiedVisualAsset[];
  readonly avgSimilarityPercent?: number;
  readonly sharedKeywords?: readonly string[];
}

export interface ClusterAssetsOptions {
  readonly mode: AssetGroupingMode;
  readonly thresholdPercent: number;
  readonly chunkSize?: number;
  readonly signal?: AbortSignal;
  readonly labels?: {
    readonly ungrouped?: string;
    readonly flatAll?: string;
    readonly similarPrefix?: (index: number) => string;
    readonly originLabel?: (origin: string) => string;
    readonly styleFallback?: string;
  };
}

const DEFAULT_CLUSTER_LABELS = {
  ungrouped: '未分组',
  flatAll: '全部资产',
  similarPrefix: (index: number) => `近似图聚类 #${index}`,
  originLabel: (origin: string) => origin,
  styleFallback: '未指定画风',
} as const;

const STYLE_HINTS_RE =
  /\b(watercolor|oil painting|anime coloring|impasto|cel shading|sketch|monochrome|greyscale|masterpiece|very aesthetic|year 20\d\d|medium|style|lineart|gouache|cel|ink)\b/i;
const COMPOSITION_HINTS_RE =
  /\b(cowboy shot|upper body|full body|portrait|close-up|wide shot|from above|from below|from side|dutch angle|depth of field|rim lighting|backlighting|cinematic|rule of thirds|looking at viewer)\b/i;
const ENVIRONMENT_HINTS_RE =
  /\b(forest|moonlight|rain|snow|lantern|palace|temple|city|night|sunset|sky|clouds|bamboo|mountain|ruins|indoors|outdoors|street|ocean|river|courtyard)\b/i;
const CLOTHING_HINTS_RE =
  /\b(hanfu|dress|robe|armor|cloak|uniform|coat|kimono|sash|hairpin|cape|hood|scarf|gloves|boots|hat|veil)\b/i;
const SUBJECT_HINTS_RE = /^\d+(girl|boy|other)s?$|^(solo|multiple girls|multiple boys|couple)$/i;

const payloadCache = new WeakMap<UnifiedVisualAsset, WeightedPromptPayload>();

function inferCategoryWeight(token: string): number {
  if (token.startsWith('artist:') || token.startsWith('by ') || token.includes('画师')) {
    return CATEGORY_SIMILARITY_WEIGHTS.artist_era;
  }
  if (STYLE_HINTS_RE.test(token)) {
    return CATEGORY_SIMILARITY_WEIGHTS.style_quality;
  }
  if (COMPOSITION_HINTS_RE.test(token)) {
    return CATEGORY_SIMILARITY_WEIGHTS.composition;
  }
  if (ENVIRONMENT_HINTS_RE.test(token)) {
    return CATEGORY_SIMILARITY_WEIGHTS.environment;
  }
  if (CLOTHING_HINTS_RE.test(token)) {
    return CATEGORY_SIMILARITY_WEIGHTS.clothing;
  }
  if (SUBJECT_HINTS_RE.test(token)) {
    return CATEGORY_SIMILARITY_WEIGHTS.subject;
  }
  return CATEGORY_SIMILARITY_WEIGHTS.unsorted;
}

/**
 * Parses NovelAI / Danbooru weighted prompt segments (`weight::tag::`, `{tag}`, `[tag]`,
 * or plain comma-separated tokens) into a weighted map for Jaccard similarity scoring.
 */
export function buildWeightedTokenMap(rawText: string): Map<string, number> {
  const map = new Map<string, number>();
  if (!rawText || !rawText.trim()) return map;

  const segments = rawText
    .split(/[,，;\n|]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const seg of segments) {
    let token = seg;
    let promptWeight = 1;

    // Numeric NovelAI weighting: `1.4::artist:foo ::` or `-1.2::simple background::`
    const naiWeightMatch = /^(-?\d+(?:\.\d+)?)::(.+?)(?:::$|$)/.exec(token);
    if (naiWeightMatch) {
      const parsed = Math.abs(Number(naiWeightMatch[1]));
      if (Number.isFinite(parsed) && parsed > 0) {
        promptWeight = Math.min(2, Math.max(0.5, parsed));
      }
      token = naiWeightMatch[2];
    } else {
      // Brace / bracket emphasis (`{{{tag}}}` or `[tag]`)
      let braceDepth = 0;
      while (token.startsWith('{') && token.endsWith('}') && token.length > 2) {
        braceDepth += 1;
        token = token.slice(1, -1).trim();
      }
      while (token.startsWith('[') && token.endsWith(']') && token.length > 2) {
        braceDepth -= 1;
        token = token.slice(1, -1).trim();
      }
      if (braceDepth !== 0) {
        promptWeight = Math.min(2, Math.max(0.5, Math.pow(1.05, braceDepth)));
      }
    }

    const normalized = token
      .replace(/::$/g, '')
      .replace(/[_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLocaleLowerCase('en-US');

    if (!normalized || normalized.length < 2) continue;
    const weighted = inferCategoryWeight(normalized) * promptWeight;
    const prev = map.get(normalized) ?? 0;
    if (weighted > prev) map.set(normalized, weighted);
  }

  return map;
}

export function extractAssetSimilarityPayload(asset: UnifiedVisualAsset): WeightedPromptPayload {
  const cached = payloadCache.get(asset);
  if (cached) return cached;

  const positiveParts: string[] = [];
  if (asset.promptText) {
    positiveParts.push(asset.promptText);
  } else if (asset.promptFingerprint && !/^[a-f0-9]{64}$/i.test(asset.promptFingerprint.trim())) {
    positiveParts.push(asset.promptFingerprint);
  }
  if (asset.stylePackId) positiveParts.push(`style:${asset.stylePackId}`);
  if (asset.recipeId) positiveParts.push(`recipe:${asset.recipeId}`);
  if (asset.summary) {
    // Strip internal atlas landmark markers before tokenizing descriptive text.
    const cleanSummary = asset.summary.replace(/\[atlas-landmark:[^\]]+\]/g, '').trim();
    if (cleanSummary) positiveParts.push(cleanSummary);
  }
  if (positiveParts.length === 0) {
    // Fallback to asset group & normalized filename tokens so unannotated imports still cluster meaningfully.
    if (asset.assetGroup) positiveParts.push(asset.assetGroup);
    const nameTokens = asset.assetName.replace(/\d+$/g, '').replace(/[-_]+/g, ', ').trim();
    if (nameTokens) positiveParts.push(nameTokens);
  }

  const positive = buildWeightedTokenMap(positiveParts.join(', '));
  const negative = buildWeightedTokenMap(asset.negativePromptText ?? '');
  const exactFingerprint = (asset.promptFingerprint || '').trim();

  const payload: WeightedPromptPayload = { positive, negative, exactFingerprint };
  payloadCache.set(asset, payload);
  return payload;
}

function weightedJaccardMapScore(
  left: Map<string, number>,
  right: Map<string, number>,
): number | null {
  if (left.size === 0 && right.size === 0) return null;
  let shared = 0;
  let total = 0;
  for (const [key, leftValue] of left) {
    const rightValue = right.get(key) ?? 0;
    shared += Math.min(leftValue, rightValue);
    total += Math.max(leftValue, rightValue);
  }
  for (const [key, rightValue] of right) {
    if (!left.has(key)) {
      total += rightValue;
    }
  }
  return total > 0 ? shared / total : null;
}

/**
 * Computes weighted Jaccard similarity in `[0, 1]` using the exact NAPS ratio:
 * 80% positive prompt weighted Jaccard + 20% negative prompt weighted Jaccard (when negative tags exist).
 */
export function computeWeightedJaccard(
  left: WeightedPromptPayload,
  right: WeightedPromptPayload,
): number {
  if (
    left.exactFingerprint &&
    right.exactFingerprint &&
    left.exactFingerprint === right.exactFingerprint
  ) {
    return 1;
  }
  const posScore = weightedJaccardMapScore(left.positive, right.positive);
  if (posScore === null) return 0;
  const negScore = weightedJaccardMapScore(left.negative, right.negative);
  if (negScore === null) return posScore;
  return posScore * 0.8 + negScore * 0.2;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function extractTopSharedKeywords(
  repPayload: WeightedPromptPayload,
  memberPayloads: WeightedPromptPayload[],
  limit = 4,
): string[] {
  const scores = new Map<string, number>();
  for (const [key, weight] of repPayload.positive) {
    let hitCount = 0;
    for (const mp of memberPayloads) {
      if (mp.positive.has(key)) hitCount += 1;
    }
    if (hitCount > 0) {
      scores.set(key, weight * hitCount);
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([k]) => k);
}

/**
 * Asynchronous, chunked clustering of visual assets.
 * Yields back to the browser event loop every `chunkSize` comparisons so large libraries
 * (hundreds or thousands of generated illustrations) never freeze the main UI thread.
 */
export async function clusterAssetsAsync(
  assets: readonly UnifiedVisualAsset[],
  options: ClusterAssetsOptions,
): Promise<AssetClusterGroup[]> {
  const { mode, signal } = options;
  const labels = {
    ungrouped: options.labels?.ungrouped ?? DEFAULT_CLUSTER_LABELS.ungrouped,
    flatAll: options.labels?.flatAll ?? DEFAULT_CLUSTER_LABELS.flatAll,
    similarPrefix: options.labels?.similarPrefix ?? DEFAULT_CLUSTER_LABELS.similarPrefix,
    originLabel: options.labels?.originLabel ?? DEFAULT_CLUSTER_LABELS.originLabel,
    styleFallback: options.labels?.styleFallback ?? DEFAULT_CLUSTER_LABELS.styleFallback,
  };
  const chunkSize = Math.max(16, options.chunkSize ?? 120);
  const clampedThreshold = Math.min(
    JACCARD_SIMILARITY_MAX,
    Math.max(JACCARD_SIMILARITY_MIN, Math.round(options.thresholdPercent)),
  );
  const minScore = clampedThreshold / 100;

  if (assets.length === 0) return [];

  if (mode === 'flat') {
    return [
      {
        key: '__flat__',
        title: labels.flatAll,
        items: [...assets],
      },
    ];
  }

  if (mode === 'folder') {
    const map = new Map<string, UnifiedVisualAsset[]>();
    for (const asset of assets) {
      const g = asset.assetGroup || '';
      const list = map.get(g) ?? [];
      list.push(asset);
      map.set(g, list);
    }
    return [...map.entries()]
      .sort(([a], [b]) => {
        if (!a && b) return 1;
        if (a && !b) return -1;
        return a.localeCompare(b);
      })
      .map(([group, items]) => ({
        key: group || '__ungrouped__',
        title: group || labels.ungrouped,
        items,
      }));
  }

  if (mode === 'origin') {
    const map = new Map<string, UnifiedVisualAsset[]>();
    for (const asset of assets) {
      const origin = asset.originKind ?? 'imported';
      const list = map.get(origin) ?? [];
      list.push(asset);
      map.set(origin, list);
    }
    return [...map.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([origin, items]) => ({
        key: `origin:${origin}`,
        title: labels.originLabel(origin),
        items,
      }));
  }

  if (mode === 'style') {
    const map = new Map<string, UnifiedVisualAsset[]>();
    for (const asset of assets) {
      const styleKey = asset.stylePackId || asset.recipeId || '';
      const list = map.get(styleKey) ?? [];
      list.push(asset);
      map.set(styleKey, list);
    }
    return [...map.entries()]
      .sort(([a], [b]) => {
        if (!a && b) return 1;
        if (a && !b) return -1;
        return a.localeCompare(b);
      })
      .map(([styleKey, items]) => ({
        key: styleKey ? `style:${styleKey}` : '__style_default__',
        title: styleKey || labels.styleFallback,
        items,
      }));
  }

  // `mode === 'similar'`: chunked asynchronous weighted Jaccard clustering
  interface WorkingCluster {
    representative: UnifiedVisualAsset;
    repPayload: WeightedPromptPayload;
    items: UnifiedVisualAsset[];
    payloads: WeightedPromptPayload[];
    scoreSum: number;
    pairCount: number;
  }

  const clusters: WorkingCluster[] = [];
  let opsSinceYield = 0;

  for (let i = 0; i < assets.length; i += 1) {
    if (signal?.aborted) return [];
    const asset = assets[i]!;
    const payload = extractAssetSimilarityPayload(asset);

    let bestCluster: WorkingCluster | null = null;
    let bestScore = -1;

    for (let c = 0; c < clusters.length; c += 1) {
      const cluster = clusters[c]!;
      const score =
        asset.sha256 &&
        cluster.representative.sha256 &&
        asset.sha256 === cluster.representative.sha256
          ? 1
          : computeWeightedJaccard(payload, cluster.repPayload);
      opsSinceYield += 1;

      if (score >= minScore && score > bestScore) {
        bestScore = score;
        bestCluster = cluster;
      }

      if (opsSinceYield >= chunkSize) {
        opsSinceYield = 0;
        await yieldToEventLoop();
        if (signal?.aborted) return [];
      }
    }

    if (bestCluster) {
      bestCluster.items.push(asset);
      bestCluster.payloads.push(payload);
      bestCluster.scoreSum += bestScore;
      bestCluster.pairCount += 1;
    } else {
      clusters.push({
        representative: asset,
        repPayload: payload,
        items: [asset],
        payloads: [payload],
        scoreSum: 1,
        pairCount: 1,
      });
    }
  }

  // Sort multi-item clusters first (largest first), then singletons.
  clusters.sort((a, b) => b.items.length - a.items.length);

  return clusters.map((cluster, idx) => {
    const avgScore = cluster.pairCount > 0 ? cluster.scoreSum / cluster.pairCount : 1;
    const sharedKeywords = extractTopSharedKeywords(cluster.repPayload, cluster.payloads, 4);
    const titleSuffix =
      sharedKeywords.length > 0
        ? ` · ${sharedKeywords.slice(0, 2).join(', ')}`
        : ` · ${cluster.representative.assetName}`;
    return {
      key: `similar:${idx}:${cluster.representative.assetId}`,
      title: `${labels.similarPrefix(idx + 1)}${titleSuffix}`,
      items: cluster.items,
      avgSimilarityPercent: Math.round(avgScore * 100),
      sharedKeywords,
    };
  });
}
