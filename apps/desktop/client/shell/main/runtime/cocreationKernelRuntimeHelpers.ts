import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import type { KnownCharacterWhitelistEntry, VariantGeneratorFn } from '@closure/desktop-agent';
import { isShowcaseSandboxPath } from '@closure/desktop-agent';
import {
  compileBookScreenwritingConstitution,
  compileChapterScreenwritingContext,
  doesEffectiveRatingTrackAllowAdult,
  formatSceneExecutionContractMarkdown,
  isAdultOnlyAssetCard,
  normalizeChapterIdParam,
  type AssetCard,
  type EffectiveRatingTrack,
  type RelationshipGraph,
} from '@closure/shared-contracts';
import { atomicWriteFileSync } from '@closure/shared-contracts/fs/atomicWrite';
import { chapterIdOfChapterFilePath } from '../db/mentionLedgerDegrade';
import { snapshotToLocalHistory } from '@closure/storage-engine/fs/localHistory';
import { registerSelfWrite } from '../fs/projectWatcher';
import { ModelResolutionError } from '@closure/shell-core/core/modelResolutionPort';
import {
  assertNotDangerousExecutableFile,
  assertNotInternalProjectMetadataPath,
  assertStrictlyInside,
  assertWithinProject,
} from '@closure/shell-core/core/pathGuard';
import { isShowcaseSandboxTarget } from '@closure/shell-core/core/showcaseExecutionPolicy';
import { isRestrictedJsonRecord } from '@closure/shell-core/core/restrictedBlockSanitizer';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import { loadProject } from '../sync';
import {
  buildDrawVariantKvMessages,
  computeGroundedDrawContextCacheKey,
  getCachedGroundedDrawContext,
  setCachedGroundedDrawContext,
} from '@closure/creative-domains/runtime/cocreationDrawContextCache';
import {
  buildCompactSceneAnchorsBundle,
  clampMarkdownToTokenBudget,
} from './cocreationSceneAnchorsHelper';
import { compileEffectiveAuthorOpinionsBlock } from '@closure/storage-engine/runtime/hindsight';
import { runUnifiedSlotOneShot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';

export {
  ensureChapterRegisteredWithBindingsUnlocked,
  loadPersistedDrawSessionBestEffort,
  mirrorStyleDiffToHindsightBestEffort,
  persistDrawSessionSnapshotBestEffort,
  retainOpeningArenaCritiqueOpinion,
  synthesizeHybridDrawVariant,
} from './cocreationDrawAndHindsightHelpers';

const PROTECTED_CORE_RELATIVE_FILES = new Set([
  'project.yaml',
  'settings/writing-rules.json',
  'atlas.json',
]);

export const DRAW_GROUNDED_CONTEXT_MAX_TOKENS = 1500;

function foldProtectedRelativePath(rel: string): string {
  return rel
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg.length > 0 && seg !== '.')
    .map((seg) =>
      seg
        .trim()
        .toLowerCase()
        .replace(/[. ]+$/u, ''),
    )
    .join('/');
}

function resolveRealPathWithAncestors(targetPath: string): string {
  const abs = path.resolve(targetPath);
  const suffix: string[] = [];
  let current = abs;
  for (;;) {
    if (existsSync(current)) {
      try {
        const real = realpathSync.native(current);
        return suffix.length > 0 ? path.join(real, ...suffix) : real;
      } catch {
        return abs;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return abs;
    suffix.unshift(path.basename(current));
    current = parent;
  }
}

export interface GroundedDrawContextResult {
  readonly markdown: string;
  readonly estimatedTokens: number;
  readonly hasTierS: boolean;
  readonly hasTierD: boolean;
  readonly hasHindsight: boolean;
  readonly sceneAnchorsMarkdown?: string;
  readonly knownCharacters?: readonly KnownCharacterWhitelistEntry[];
  readonly activeRelationAdvanceCaps?: ReadonlyArray<{
    readonly sceneId: string;
    readonly title?: string;
    readonly cap: string;
    readonly note?: string;
  }>;
}

function readProjectWritingRulesSafe(projectPath: string): Record<string, unknown> | null {
  for (const rel of ['settings/writing-rules.json', '.closure/writing-rules.json']) {
    try {
      const abs = path.resolve(projectPath, rel);
      assertWithinProject(projectPath, abs);
      if (!existsSync(abs)) continue;
      const parsed = JSON.parse(readFileSync(abs, 'utf8')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Ignore unreadable optional rules file.
    }
  }
  return null;
}

function filterRelationshipGraphForTrack(
  rawGraph: unknown,
  hiddenAdultCardIds: ReadonlySet<string>,
  allowAdult: boolean,
): RelationshipGraph | undefined {
  if (!rawGraph || typeof rawGraph !== 'object' || Array.isArray(rawGraph)) return undefined;
  const g = rawGraph as RelationshipGraph;
  if (allowAdult) return g;
  const hiddenNodeIds = new Set<string>();
  const nodes = (Array.isArray(g.nodes) ? g.nodes : []).filter((n) => {
    if (isAdultOnlyAssetCard(n) || (n.assetCardId && hiddenAdultCardIds.has(n.assetCardId))) {
      if (n.id) hiddenNodeIds.add(n.id);
      return false;
    }
    return true;
  });
  const isHidden = (id: string) => hiddenNodeIds.has(id) || hiddenAdultCardIds.has(id);
  const edges = (Array.isArray(g.edges) ? g.edges : []).filter(
    (e) => !isAdultOnlyAssetCard(e) && !isHidden(e.from) && !isHidden(e.to),
  );
  return { ...g, nodes, edges };
}

export async function loadGroundedDrawContextForProject(input: {
  readonly projectPath: string;
  readonly targetChapterId?: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly basePrompt?: string;
  readonly mode?: 'standard' | 'opening' | 'scenario_pivot' | 'next_beat_cards';
  readonly includeSceneAnchors?: boolean;
  readonly maxTokens?: number;
  readonly globalDbPath?: string;
  readonly sqliteActiveGeneration?: string | number;
  readonly hindsightEpoch?: string | number;
}): Promise<GroundedDrawContextResult> {
  const maxTokens = Math.max(
    200,
    Math.min(DRAW_GROUNDED_CONTEXT_MAX_TOKENS, input.maxTokens ?? DRAW_GROUNDED_CONTEXT_MAX_TOKENS),
  );
  const includeAnchors = input.includeSceneAnchors === true || input.mode === 'next_beat_cards';
  const cacheMode = input.mode === 'next_beat_cards' ? 'scenario_pivot' : input.mode;
  const cacheKey = computeGroundedDrawContextCacheKey({
    ...input,
    mode: cacheMode,
    maxTokens,
  });
  if (!includeAnchors) {
    const cached = getCachedGroundedDrawContext(cacheKey);
    if (cached) return cached;
  }
  const allowAdult = doesEffectiveRatingTrackAllowAdult(input.effectiveRatingTrack);
  const isSandbox =
    isShowcaseSandboxPath(input.projectPath) || isShowcaseSandboxTarget(input.projectPath);

  let project: Record<string, unknown> | null = null;
  try {
    if (existsSync(path.join(input.projectPath, 'project.yaml'))) {
      project = loadProject(input.projectPath) as Record<string, unknown> | null;
    }
  } catch {
    project = null;
  }

  const writingRules = readProjectWritingRulesSafe(input.projectPath);

  let opinionsMarkdown = '';
  if (!isSandbox) {
    try {
      const block = await compileEffectiveAuthorOpinionsBlock({
        projectPath: input.projectPath,
        globalDbPath: input.globalDbPath,
        chapterId: input.targetChapterId ?? null,
        query: input.basePrompt?.slice(0, 400),
        effectiveAllowAdult: allowAdult,
        maxChars: 950,
        topK: 6,
      });
      opinionsMarkdown = block.markdown.trim();
    } catch {
      opinionsMarkdown = '';
    }
  }

  const tierS = compileBookScreenwritingConstitution({
    creativeBrief: (project?.creative_brief as Record<string, unknown> | undefined) ?? null,
    writingRules,
    effectiveAuthorOpinionsBlock: opinionsMarkdown || null,
    maxChars: 1350,
  });

  let tierDMarkdown = '';
  let sceneAnchorsMarkdown = '';
  let knownCharacters: KnownCharacterWhitelistEntry[] | undefined;
  let activeRelationAdvanceCaps:
    | Array<{
        readonly sceneId: string;
        readonly title?: string;
        readonly cap: string;
        readonly note?: string;
      }>
    | undefined;
  if (project) {
    const episodes = Array.isArray(project.episode_outlines)
      ? (project.episode_outlines as Array<Record<string, unknown>>)
      : [];
    const novelChapters = Array.isArray(
      (project.novel as { chapters?: unknown[] } | undefined)?.chapters,
    )
      ? (project.novel as { chapters: Array<Record<string, unknown>> }).chapters
      : [];
    const normalizedChId = input.targetChapterId?.trim()
      ? normalizeChapterIdParam(input.targetChapterId)
      : undefined;
    const matchedChapter = normalizedChId
      ? novelChapters.find(
          (ch) => typeof ch?.id === 'string' && normalizeChapterIdParam(ch.id) === normalizedChId,
        )
      : undefined;
    let targetEpisodeId: string | undefined;
    if (
      matchedChapter &&
      Array.isArray(matchedChapter.episodeRefs) &&
      typeof matchedChapter.episodeRefs[0] === 'string'
    ) {
      targetEpisodeId = matchedChapter.episodeRefs[0];
    } else if (matchedChapter && typeof matchedChapter.sort_order === 'number') {
      const byIdx = episodes.find((e) => e?.index === matchedChapter.sort_order);
      if (typeof byIdx?.id === 'string') targetEpisodeId = byIdx.id;
    } else if (input.mode === 'opening' || !normalizedChId) {
      const sorted = [...episodes].sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0));
      if (typeof sorted[0]?.id === 'string') targetEpisodeId = sorted[0].id;
    }

    const rawCards = Array.isArray(project.asset_cards)
      ? (project.asset_cards as Array<Record<string, unknown>>)
      : [];
    const hiddenAdultCardIds = new Set<string>();
    const safeCards = allowAdult
      ? rawCards
      : rawCards.filter((card) => {
          if (isRestrictedJsonRecord(card, { stripAuthorOnly: false, stripAdultOnly: true })) {
            if (typeof card.id === 'string' && card.id.trim())
              hiddenAdultCardIds.add(card.id.trim());
            return false;
          }
          return true;
        });
    const safeRelationshipGraph = filterRelationshipGraphForTrack(
      project.relationship_graph,
      hiddenAdultCardIds,
      allowAdult,
    );

    const contract = compileChapterScreenwritingContext({
      episodeId: targetEpisodeId,
      chapterId: normalizedChId,
      episodes: episodes as never,
      outline: ((project.outline_v2 ?? project.outline) as never) ?? null,
      sceneGraph: (project.scene_graph as never) ?? null,
      emotionCurve: (project.emotion_curve as never) ?? null,
      infoReleaseMap: (project.info_release_map as never) ?? null,
      assetCards: safeCards as never,
      growthCurves: (project.growth_curve as never) ?? null,
      relationshipGraph: safeRelationshipGraph ?? null,
      creativeBrief: (project.creative_brief as Record<string, unknown> | undefined) ?? null,
    });
    tierDMarkdown = formatSceneExecutionContractMarkdown(contract, { maxChars: 1450 }).trim();
    if (includeAnchors) {
      const anchors = buildCompactSceneAnchorsBundle({
        projectPath: input.projectPath,
        project,
        safeCards: safeCards as unknown as AssetCard[],
        hiddenAdultCardIds,
        safeRelationshipGraph,
        targetEpisodeId,
        contract,
        allowAdult,
        isSandbox,
      });
      sceneAnchorsMarkdown = anchors.markdown;
      knownCharacters = anchors.knownCharacters;
      activeRelationAdvanceCaps = anchors.activeRelationAdvanceCaps;
    }
  }

  const combinedRaw = [tierS.markdown.trim(), tierDMarkdown, sceneAnchorsMarkdown]
    .filter(Boolean)
    .join('\n\n');
  if (!combinedRaw) {
    const emptyResult: GroundedDrawContextResult = {
      markdown: '',
      estimatedTokens: 0,
      hasTierS: false,
      hasTierD: false,
      hasHindsight: false,
      ...(knownCharacters ? { knownCharacters } : {}),
      ...(activeRelationAdvanceCaps ? { activeRelationAdvanceCaps } : {}),
    };
    if (!includeAnchors) setCachedGroundedDrawContext(cacheKey, emptyResult);
    return { ...emptyResult };
  }

  const { stripStructuredRestrictedBlocks } = await import('@closure/desktop-agent');
  const safeCombined = allowAdult
    ? combinedRaw
    : stripStructuredRestrictedBlocks(combinedRaw, {
        stripAuthorOnly: false,
        stripAdultOnly: true,
      });
  const safeAnchors =
    sceneAnchorsMarkdown && !allowAdult
      ? stripStructuredRestrictedBlocks(sceneAnchorsMarkdown, {
          stripAuthorOnly: false,
          stripAdultOnly: true,
        })
      : sceneAnchorsMarkdown;
  const bounded = clampMarkdownToTokenBudget(safeCombined, maxTokens);
  const result: GroundedDrawContextResult = {
    markdown: bounded.text,
    estimatedTokens: bounded.tokens,
    hasTierS: tierS.markdown.trim().length > 0,
    hasTierD: tierDMarkdown.length > 0,
    hasHindsight: opinionsMarkdown.length > 0,
    ...(safeAnchors ? { sceneAnchorsMarkdown: safeAnchors } : {}),
    ...(knownCharacters ? { knownCharacters } : {}),
    ...(activeRelationAdvanceCaps ? { activeRelationAdvanceCaps } : {}),
  };
  if (!includeAnchors) setCachedGroundedDrawContext(cacheKey, result);
  return { ...result };
}

/** Production Draw Mode / Opening Arena variant generator backed by main-process gateway. */
export function createProductionDrawVariantGenerator(options?: {
  readonly projectPath?: string;
  readonly effectiveRatingTrack?: EffectiveRatingTrack;
  readonly targetChapterId?: string;
}): VariantGeneratorFn {
  return async ({
    direction,
    basePrompt,
    baselineText,
    mode,
    groundedContext,
    antiClicheBlacklist,
    peerDirections,
    abort,
  }) => {
    abort.throwIfAborted();
    const kvMessages = buildDrawVariantKvMessages({
      direction,
      basePrompt,
      baselineText,
      mode,
      groundedContext,
      antiClicheBlacklist,
      peerDirections,
    });

    try {
      const response = await runUnifiedSlotOneShot({
        projectPath: options?.projectPath,
        source: 'draw-variants',
        slotPriority: ['writer-draft'],
        system: kvMessages.systemPrompt,
        user: kvMessages.userPrompt,
        lane: 'dialogue',
        cacheControl: kvMessages.cacheControl,
        effectiveRatingTrack: options?.effectiveRatingTrack,
        ...(options?.targetChapterId ? { targetChapterId: options.targetChapterId } : {}),
        abortSignal: abort,
      });
      const text = response.text?.trim() ?? '';
      if (!text) throw new Error('draw-variants/empty-model-response');
      return text;
    } catch (err) {
      if (
        err instanceof ModelResolutionError ||
        (err instanceof Error && err.name === 'ModelResolutionError')
      ) {
        throw new Error(`draw-variants/no-configured-model: ${err.message}`);
      }
      throw err;
    }
  };
}

export async function defaultSafeTrashFile(absPath: string, projectPath: string): Promise<void> {
  assertStrictlyInside(projectPath, absPath);
  try {
    const electron = await import('electron');
    if (typeof electron?.shell?.trashItem === 'function') {
      await electron.shell.trashItem(absPath);
      return;
    }
  } catch {
    // Non-Electron headless test runtime — quarantine into project `.closure/trash/`.
  }
  const trashDir = path.join(path.resolve(projectPath), '.closure', 'trash');
  await mkdir(trashDir, { recursive: true });
  const quarantined = path.join(trashDir, `${Date.now()}-${path.basename(absPath)}`);
  assertStrictlyInside(projectPath, quarantined);
  await rename(absPath, quarantined);
}

export function resolveSafeRelativeTarget(
  projectPath: string,
  relPath: string,
  assertWritable: (target: string) => void,
  options: { readonly allowProtectedCore?: boolean } = {},
): string {
  if (typeof relPath !== 'string')
    throw new Error(`cocreation-kernel: unsafe relative path "${String(relPath)}"`);
  const trimmed = relPath.trim();
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    /^[a-zA-Z]:/.test(trimmed) ||
    /^\\\\/.test(trimmed) ||
    trimmed.startsWith('//')
  ) {
    throw new Error(`cocreation-kernel: unsafe relative path "${relPath}"`);
  }
  const unix = trimmed.replace(/\\/g, '/').replace(/^\//, '');
  if (!unix) throw new Error(`cocreation-kernel: unsafe relative path "${relPath}"`);
  const rawSegments = unix.split('/');
  if (
    rawSegments.some((seg) => seg === '' || seg === '..') ||
    rawSegments[rawSegments.length - 1] === '.'
  ) {
    throw new Error(`cocreation-kernel: unsafe relative path "${relPath}"`);
  }
  const normalized = path.posix.normalize(unix);
  if (
    !normalized ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.startsWith('/')
  ) {
    throw new Error(`cocreation-kernel: unsafe relative path "${relPath}"`);
  }

  const resolvedProject = path.resolve(projectPath);
  const abs = path.resolve(resolvedProject, normalized);
  assertStrictlyInside(resolvedProject, abs);

  try {
    assertNotDangerousExecutableFile(abs);
  } catch (err) {
    throw new Error(
      `cocreation-kernel: forbidden-executable-extension (${err instanceof Error ? err.message : String(err)})`,
    );
  }
  try {
    assertNotInternalProjectMetadataPath(abs, resolvedProject);
  } catch (err) {
    throw new Error(
      `cocreation-kernel: protected-core-file (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  if (options.allowProtectedCore !== true) {
    const foldedLexical = foldProtectedRelativePath(path.relative(resolvedProject, abs));
    let foldedReal: string | null = null;
    try {
      foldedReal = foldProtectedRelativePath(
        path.relative(
          resolveRealPathWithAncestors(resolvedProject),
          resolveRealPathWithAncestors(abs),
        ),
      );
    } catch {
      // Ignore realpath failure; lexical check still enforces guard.
    }
    if (
      PROTECTED_CORE_RELATIVE_FILES.has(foldedLexical) ||
      (foldedReal !== null && PROTECTED_CORE_RELATIVE_FILES.has(foldedReal))
    ) {
      throw new Error(`cocreation-kernel: protected-core-file "${normalized}"`);
    }
  }

  assertWritable(abs);
  return abs;
}

export { preserveChapterFrontmatter as preserveChapterFrontmatterForWrite } from '@closure/shared-contracts';

export async function atomicWriteProjectFileUnlocked(
  projectPath: string,
  absPath: string,
  content: string,
): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true });
  try {
    snapshotToLocalHistory(projectPath, absPath, content);
  } catch {
    /* ignore */
  }
  try {
    registerSelfWrite(absPath);
  } catch {
    /* ignore */
  }
  atomicWriteFileSync(absPath, content, 'utf-8');
}

export async function runChapterPostWriteSyncUnlocked(
  projectPath: string,
  relativePaths: readonly string[],
  reasonPrefix: string,
): Promise<void> {
  const seenChapters = new Set<string>();
  const validRelPaths: string[] = [];
  let hasValidNonChapterMutation = false;
  for (const rel of relativePaths) {
    const clean = rel.replace(/\\/g, '/').replace(/^\/+/, '').trim();
    if (!clean || clean.includes('\0') || clean.split('/').includes('..')) continue;
    const abs = path.resolve(projectPath, clean);
    try {
      assertStrictlyInside(projectPath, abs);
    } catch {
      continue;
    }
    validRelPaths.push(clean);
    try {
      registerSelfWrite(abs);
    } catch {
      /* ignore */
    }
    const chapterId = chapterIdOfChapterFilePath(abs, projectPath);
    if (!chapterId) {
      hasValidNonChapterMutation = true;
      continue;
    }
    if (seenChapters.has(chapterId)) continue;
    seenChapters.add(chapterId);

    if (existsSync(abs)) {
      try {
        registerSelfWrite(path.join(projectPath, 'project.yaml'));
      } catch {
        /* ignore */
      }
      try {
        const content = await readFile(abs, 'utf8');
        const { syncChapterMetaInProjectDocumentUnlocked } = await import(
          '../ipc/chapterTitleSync'
        );
        await syncChapterMetaInProjectDocumentUnlocked(projectPath, chapterId, content, {
          syncExplicitTitle: true,
        });
      } catch {
        /* ignore */
      }
      try {
        const { reportChapterFileWritten } = await import('../fs/sourceObserver');
        reportChapterFileWritten(projectPath, chapterId);
      } catch {
        /* ignore */
      }
    }
    try {
      const { markImportedChapterStaleNoLlm } = await import('../ipc/projectMetaIpc');
      await markImportedChapterStaleNoLlm(projectPath, chapterId);
    } catch {
      /* ignore */
    }
    void import('../graphRag/applicationProduction')
      .then((m) =>
        m.scheduleBestEffortSdkNwmPostWriteRefresh({
          projectPath,
          reason: `${reasonPrefix}:${chapterId}`,
        }),
      )
      .catch(() => undefined);
  }
  if (validRelPaths.length > 0) {
    try {
      notifyUI({
        type: 'file:changed',
        projectPath,
        path: validRelPaths[0],
        paths: validRelPaths,
      });
    } catch {
      /* ignore */
    }
  }
  for (const chapterId of seenChapters) {
    try {
      notifyUI({ type: 'chapter:changed', projectPath, chapterId });
    } catch {
      /* ignore */
    }
  }
  if (seenChapters.size === 0 && hasValidNonChapterMutation) {
    void import('../graphRag/applicationProduction')
      .then((m) =>
        m.scheduleBestEffortSdkNwmPostWriteRefresh({
          projectPath,
          reason: `${reasonPrefix}:project_assets`,
        }),
      )
      .catch(() => undefined);
  }
}

export async function readCurrentOverlayHashes(
  projectPath: string,
  targetPaths: readonly string[],
): Promise<Record<string, string | undefined> | undefined> {
  if (targetPaths.length === 0) return undefined;
  const hashes: Record<string, string | undefined> = {};
  for (const targetPath of targetPaths) {
    if (targetPath in hashes) continue;
    try {
      const clean = targetPath.replace(/\\/g, '/').replace(/^\/+/, '').trim();
      if (!clean || clean.includes('\0') || clean.split('/').includes('..')) {
        hashes[targetPath] = undefined;
        continue;
      }
      const abs = path.resolve(projectPath, clean);
      assertStrictlyInside(projectPath, abs);
      const raw = await readFile(abs, 'utf8');
      hashes[targetPath] = createHash('sha256').update(raw, 'utf8').digest('hex');
    } catch {
      hashes[targetPath] = undefined;
    }
  }
  return hashes;
}
