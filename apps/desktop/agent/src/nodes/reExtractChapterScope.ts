import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  CastDeclaration,
  MentionSignal,
  WorldPatch,
  WorldPatchInput,
} from '@closure/shared-contracts';
import type { ToolDefinition } from '../types';
import { executeChainToolCall } from '../gateway';
import { currentNativeChapterOperation } from './native-chapter-operation';
import { isAbortError } from './llm-node';

export interface ReExtractMentionRecordInput {
  readonly episodeId: string;
  readonly draftText: string;
  readonly declaration?: CastDeclaration;
  readonly plannedAssetRefs?: readonly string[];
}

export interface ReExtractMentionRecordResult {
  readonly ok: boolean;
  readonly rowCount?: number;
  readonly signals?: readonly MentionSignal[];
  readonly synopsis?: string;
  readonly degradedReasons?: readonly string[];
  readonly rows?: readonly Record<string, unknown>[];
  readonly reason?: string;
}

export interface ReExtractChapterHostCallbacks {
  readonly loadEpisodeWorldPatches?: (
    episodeId: string,
  ) => Promise<readonly WorldPatch[] | undefined> | readonly WorldPatch[] | undefined;
  readonly loadEpisodeWorldEvents?: (
    episodeId: string,
  ) => Promise<unknown | undefined> | unknown | undefined;
  readonly recordReExtractedMentions?: (
    input: ReExtractMentionRecordInput,
  ) => Promise<ReExtractMentionRecordResult>;
}

export interface ReExtractChapterHostBridge {
  forProject(
    projectPath: string,
    chapterId: string,
    episodeId: string,
  ): ReExtractChapterHostCallbacks;
}

export interface ReExtractChapterScope extends ReExtractChapterHostCallbacks {
  readonly projectPath: string;
  readonly parentSessionId: string;
  readonly chapterId: string;
  readonly episodeId: string;
  readonly draftText?: string;
  readonly abort: AbortSignal;
}

export const RE_EXTRACT_HOST_BRIDGE_SYMBOL = Symbol.for('closure.reExtractChapterHostBridge');

const reExtractChapterScopeStorage = new AsyncLocalStorage<ReExtractChapterScope>();

export function registerReExtractChapterHostBridge(
  bridge: ReExtractChapterHostBridge | undefined,
): void {
  (globalThis as Record<symbol, ReExtractChapterHostBridge | undefined>)[
    RE_EXTRACT_HOST_BRIDGE_SYMBOL
  ] = bridge;
}

export function getReExtractChapterHostBridge(): ReExtractChapterHostBridge | undefined {
  return (globalThis as Record<symbol, ReExtractChapterHostBridge | undefined>)[
    RE_EXTRACT_HOST_BRIDGE_SYMBOL
  ];
}

export function currentReExtractChapterScope(): ReExtractChapterScope | null {
  return reExtractChapterScopeStorage.getStore() ?? null;
}

export function runWithReExtractChapterScope<T>(
  scope: ReExtractChapterScope,
  run: () => Promise<T>,
): Promise<T> {
  return reExtractChapterScopeStorage.run(scope, run);
}

/**
 * Project in-chain `world_state.events` writes into `WorldPatch[]` for emotion-verify DTW
 * during authoritative `reExtractChapter` runs.
 */
export function extractWorldPatchesFromEventsArtifact(
  worldEventsArtifact: unknown,
  episodeId?: string,
): WorldPatch[] | undefined {
  if (!worldEventsArtifact || typeof worldEventsArtifact !== 'object') return undefined;
  const writes = (worldEventsArtifact as { writes?: unknown }).writes;
  if (!Array.isArray(writes)) return undefined;
  const out: WorldPatch[] = [];
  const prefix = episodeId ? `${episodeId}:` : undefined;
  let seq = 0;
  for (const write of writes) {
    if (!write || typeof write !== 'object') continue;
    const rec = write as {
      sliceId?: unknown;
      episodeId?: unknown;
      storyTime?: unknown;
      patches?: unknown;
    };
    const sliceId = typeof rec.sliceId === 'string' ? rec.sliceId : '';
    if (!sliceId) continue;
    if (prefix && rec.episodeId !== episodeId && !sliceId.startsWith(prefix)) continue;
    if (!Array.isArray(rec.patches)) continue;
    const storyTime =
      typeof rec.storyTime === 'number' && Number.isFinite(rec.storyTime) ? rec.storyTime : 0;
    for (const rawPatch of rec.patches) {
      if (!rawPatch || typeof rawPatch !== 'object') continue;
      const patch = rawPatch as WorldPatchInput;
      if (
        typeof patch.subjectId !== 'string' ||
        typeof patch.axis !== 'string' ||
        typeof patch.path !== 'string' ||
        typeof patch.op !== 'string'
      )
        continue;
      out.push({
        ...patch,
        id: `${sliceId}#reextract-${++seq}`,
        sliceId,
        source: 'derived',
        storyTime,
      });
    }
  }
  return out;
}

/**
 * Resolve emotional world patches for `emotion-verify-node`:
 * - Normal `write_chapter` runs (and non-reExtract callers) always use `fetchViaTool`.
 * - Active `reExtractChapter` runs without a `NativeChapterOperation` prefer the in-chain
 *   `world_state.events` writes, falling back to the host bridge when world extraction was skipped.
 */
export async function resolveEmotionVerifyWorldPatches(
  projectPath: string,
  artifacts: Record<string, unknown>,
  currentEpisodeId: string | undefined,
  fetchViaTool: (projectPath: string) => Promise<WorldPatch[] | undefined>,
  onError: (err: unknown) => void,
): Promise<readonly WorldPatch[] | undefined> {
  const reExtractScope = currentReExtractChapterScope();
  if (
    !currentNativeChapterOperation() &&
    reExtractScope &&
    reExtractScope.projectPath === projectPath
  ) {
    reExtractScope.abort.throwIfAborted();
    const fromEvents = extractWorldPatchesFromEventsArtifact(
      artifacts['world_state.events'],
      currentEpisodeId ?? reExtractScope.episodeId,
    );
    if (fromEvents !== undefined) return fromEvents;
    if (reExtractScope.loadEpisodeWorldPatches) {
      try {
        const loaded = await reExtractScope.loadEpisodeWorldPatches(
          currentEpisodeId ?? reExtractScope.episodeId,
        );
        reExtractScope.abort.throwIfAborted();
        return loaded;
      } catch (err) {
        if (isAbortError(err)) throw err;
        onError(err);
        return undefined;
      }
    }
    return undefined;
  }
  try {
    const allPatches = await fetchViaTool(projectPath);
    if (allPatches && currentEpisodeId) {
      const prefix = `${currentEpisodeId}:`;
      return allPatches.filter((p) => p.sliceId.startsWith(prefix));
    }
    return allPatches;
  } catch (err) {
    if (isAbortError(err)) throw err;
    onError(err);
    return undefined;
  }
}

export function canBridgeReExtractMentions(projectPath: string, episodeId: string): boolean {
  const scope = currentReExtractChapterScope();
  return (
    !currentNativeChapterOperation() &&
    scope !== null &&
    scope.projectPath === projectPath &&
    scope.episodeId === episodeId &&
    typeof scope.recordReExtractedMentions === 'function'
  );
}

export async function dispatchMentionLedgerWrite(input: {
  projectPath: string;
  episodeId: string;
  draftText: string | undefined;
  fallbackDraftText?: string;
  declaration: CastDeclaration | undefined;
  plannedAssetRefs: readonly string[] | undefined;
  tool: ToolDefinition | undefined;
}): Promise<unknown> {
  const operation = currentNativeChapterOperation();
  const {
    projectPath,
    episodeId,
    draftText,
    fallbackDraftText,
    declaration,
    plannedAssetRefs,
    tool,
  } = input;
  if (operation && operation.projectPath === projectPath && draftText !== undefined && tool) {
    const result = await executeChainToolCall({
      tool,
      toolId: 'record_episode_mentions',
      params: {
        episodeId,
        ...(declaration !== undefined ? { declaration } : {}),
        draftText,
        ...(plannedAssetRefs !== undefined ? { plannedAssetRefs } : {}),
      },
      ctx: operation.derivativeToolContext(),
      grant: { workflowId: 'chapter-chain', stage: 'mention-ledger' },
    });
    return (result as { metadata?: unknown } | undefined)?.metadata;
  }
  const reExtractScope = currentReExtractChapterScope();
  const reExtractDraftText = draftText ?? reExtractScope?.draftText ?? fallbackDraftText;
  if (
    reExtractScope &&
    reExtractScope.projectPath === projectPath &&
    reExtractScope.episodeId === episodeId &&
    reExtractDraftText !== undefined &&
    typeof reExtractScope.recordReExtractedMentions === 'function'
  ) {
    reExtractScope.abort.throwIfAborted();
    return reExtractScope.recordReExtractedMentions({
      episodeId,
      draftText: reExtractDraftText,
      ...(declaration !== undefined ? { declaration } : {}),
      ...(plannedAssetRefs !== undefined ? { plannedAssetRefs } : {}),
    });
  }
  throw new Error('mention-accepted-native-input-required');
}
