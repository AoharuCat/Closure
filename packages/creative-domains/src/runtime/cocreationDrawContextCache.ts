import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  normalizeChapterIdParam,
  stripLeadingFrontmatter,
  type EffectiveRatingTrack,
} from '@closure/shared-contracts';
import { LruTtlCache } from '@closure/shell-core/research/netGuard';

export interface GroundedDrawContextSnapshot {
  readonly markdown: string;
  readonly estimatedTokens: number;
  readonly hasTierS: boolean;
  readonly hasTierD: boolean;
  readonly hasHindsight: boolean;
}

const DRAW_CONTEXT_CACHE_TTL_MS = 5 * 60 * 1000;
const DRAW_CONTEXT_CACHE_CAPACITY = 64;

let groundedDrawContextCache = new LruTtlCache<GroundedDrawContextSnapshot>(
  DRAW_CONTEXT_CACHE_TTL_MS,
  DRAW_CONTEXT_CACHE_CAPACITY,
);

function sha256FileBestEffort(filePath: string): string {
  try {
    if (!existsSync(filePath)) return 'missing';
    return createHash('sha256').update(readFileSync(filePath)).digest('hex');
  } catch {
    return 'unreadable';
  }
}

function statSignatureBestEffort(filePath: string): string {
  try {
    if (!existsSync(filePath)) return '0:0';
    const st = statSync(filePath, { bigint: true });
    return `${st.size.toString()}:${st.mtimeNs.toString()}`;
  } catch {
    return 'err';
  }
}

function sqliteGenerationSignature(dbPath: string): string {
  return `${statSignatureBestEffort(dbPath)}|${statSignatureBestEffort(`${dbPath}-wal`)}`;
}

export interface GroundedDrawContextCacheKeyInput {
  readonly projectPath: string;
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly basePrompt?: string;
  readonly mode?: 'standard' | 'opening' | 'scenario_pivot';
  readonly maxTokens: number;
  readonly globalDbPath?: string;
  readonly sqliteActiveGeneration?: string | number;
  readonly hindsightEpoch?: string | number;
}

/**
 * Computes a deterministic cache key incorporating all authoritative truth generations:
 * `(projectKey, chapterId, projectYamlSha, sqliteActiveGeneration, hindsightEpoch, effectiveRatingTrack)`
 * plus writing-rules hash and query parameters so stale reads or track bleed cannot occur.
 */
export function computeGroundedDrawContextCacheKey(
  input: GroundedDrawContextCacheKeyInput,
): string {
  const projectKey = path.resolve(input.projectPath).replace(/\\/g, '/').toLowerCase();
  const chapterId = input.targetChapterId?.trim()
    ? normalizeChapterIdParam(input.targetChapterId)
    : '__none__';
  const projectYamlSha = sha256FileBestEffort(path.join(input.projectPath, 'project.yaml'));
  const rulesPrimarySha = sha256FileBestEffort(
    path.join(input.projectPath, 'settings', 'writing-rules.json'),
  );
  const rulesFallbackSha = sha256FileBestEffort(
    path.join(input.projectPath, '.closure', 'writing-rules.json'),
  );
  const workspaceDbPath = path.join(input.projectPath, '.closure', 'workspace.sqlite');
  const sqliteActiveGeneration =
    input.sqliteActiveGeneration !== undefined
      ? String(input.sqliteActiveGeneration)
      : sqliteGenerationSignature(workspaceDbPath);
  const globalHindsightDbPath = input.globalDbPath?.trim();
  const hindsightEpoch =
    input.hindsightEpoch !== undefined
      ? String(input.hindsightEpoch)
      : globalHindsightDbPath
        ? `${sqliteGenerationSignature(workspaceDbPath)}|${sqliteGenerationSignature(globalHindsightDbPath)}`
        : sqliteGenerationSignature(workspaceDbPath);
  const promptHash = input.basePrompt
    ? createHash('sha256').update(input.basePrompt.slice(0, 400)).digest('hex').slice(0, 16)
    : 'none';

  return JSON.stringify([
    projectKey,
    chapterId,
    projectYamlSha,
    rulesPrimarySha,
    rulesFallbackSha,
    sqliteActiveGeneration,
    hindsightEpoch,
    input.effectiveRatingTrack,
    input.mode ?? 'standard',
    input.maxTokens,
    promptHash,
  ]);
}

export function getCachedGroundedDrawContext(key: string): GroundedDrawContextSnapshot | undefined {
  const hit = groundedDrawContextCache.get(key);
  return hit ? { ...hit } : undefined;
}

export function setCachedGroundedDrawContext(
  key: string,
  value: GroundedDrawContextSnapshot,
): void {
  groundedDrawContextCache.set(key, { ...value });
}

export function resetGroundedDrawContextCacheForTests(options?: {
  ttlMs?: number;
  capacity?: number;
  now?: () => number;
}): void {
  groundedDrawContextCache = new LruTtlCache<GroundedDrawContextSnapshot>(
    options?.ttlMs ?? DRAW_CONTEXT_CACHE_TTL_MS,
    options?.capacity ?? DRAW_CONTEXT_CACHE_CAPACITY,
    options?.now,
  );
}

export interface DrawVariantKvMessagesInput {
  readonly direction: {
    readonly label: string;
    readonly stylePrompt: string;
    readonly focusTags?: readonly string[];
  };
  readonly basePrompt: string;
  readonly baselineText?: string;
  readonly mode?: string;
  readonly groundedContext?: string;
  readonly antiClicheBlacklist?: readonly string[];
  readonly peerDirections?: ReadonlyArray<{ readonly label: string }>;
}

/**
 * Partitions Draw Mode / Opening Arena prompt into a byte-identical shared `systemPrompt`
 * (mode + sorted anti-cliche blacklist + grounded context + baseline prose) with `cacheControl: true`
 * and a per-variant dynamic `userPrompt` (direction + sibling divergence + base prompt).
 */
export function buildDrawVariantKvMessages(input: DrawVariantKvMessagesInput): {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly cacheControl: true;
} {
  const cleanBaseline = input.baselineText
    ? stripLeadingFrontmatter(input.baselineText).trim()
    : '';
  const sortedBlacklist = input.antiClicheBlacklist?.length
    ? [...input.antiClicheBlacklist].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  const systemParts = [
    'You are a literary co-creation prose generator. Return ONLY the rewritten/drafted scene text matching the requested direction, without meta-commentary.',
    ...(input.mode ? [`Generation Mode: ${input.mode}`] : []),
    ...(sortedBlacklist.length > 0
      ? [`Anti-Cliché Blacklist (FORBIDDEN phrases): ${sortedBlacklist.join('、')}`]
      : []),
    ...(input.groundedContext?.trim()
      ? [`[Grounded Book & Chapter Screenwriting Context]\n${input.groundedContext.trim()}`]
      : []),
    ...(cleanBaseline ? [`Current Baseline Text:\n${cleanBaseline}`] : []),
  ];
  const userParts = [
    `[Direction: ${input.direction.label}]`,
    `Style Guidance: ${input.direction.stylePrompt.trim()}`,
    ...(input.direction.focusTags?.length
      ? [`Focus Tags: ${input.direction.focusTags.join(', ')}`]
      : []),
    ...(input.peerDirections?.length
      ? [
          `Diverge sharply from sibling candidates: ${input.peerDirections.map((p) => p.label).join(' / ')}`,
        ]
      : []),
    `Base Prompt:\n${input.basePrompt.trim()}`,
  ];
  return {
    systemPrompt: systemParts.join('\n\n'),
    userPrompt: userParts.join('\n\n'),
    cacheControl: true,
  };
}
