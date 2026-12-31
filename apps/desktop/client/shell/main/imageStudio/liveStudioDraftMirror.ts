/**
 * In-memory live multi-tab Visual Studio draft mirror (`projectPath`-scoped, zero disk I/O).
 *
 * Bridges renderer Visual Studio composer tabs (`visual-studio:sync-live-draft`) and
 * Agent co-editing (`studio_prompt_edit`) with real-time push (`visual-studio:draft-patched`).
 *
 * Security invariants:
 * - Strictly Fail-Closed on `00000` / showcase sandbox writes (`SHOWCASE_SANDBOX_READONLY`).
 * - Strictly Fail-Closed on All-Ages projects against NSFW / R18 positive prompt or character
 *   slot edits (`ADULT_CONTENT_BLOCKED_ON_ALL_AGES`).
 * - NEVER triggers any image generation request or Anlas billing — pure draft co-editing.
 * - Auto-clears stale project state on project switch, WebContents destruction, or shutdown.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, type WebContents } from 'electron';
import { DEFAULT_NSFW_TAGS, normalizeNsfwWord } from '@closure/novelai-core';
import {
  VISUAL_STUDIO_LIVE_MAX_TABS,
  detectConservativeRatingScope,
  visualStylePackSchema,
  visualStudioDraftPatchPayloadSchema,
  visualStudioLiveDraftSnapshotSchema,
  type EffectiveRatingTrackDecision,
  type VisualStudioDraftPatchFields,
  type VisualStudioDraftPatchPayload,
  type VisualStudioDraftPatchedEvent,
  type VisualStudioLiveCharPoint,
  type VisualStudioLiveCharPointPatch,
  type VisualStudioLiveDraftSnapshot,
  type VisualStudioLiveTabSummary,
  type VisualStudioLockedStylePackSummary,
  type VisualStudioRecentAssetSummary,
  type VisualStudioSyncLiveDraftResult,
  type VisualStylePack,
} from '@closure/shared-contracts';
import { VISUAL_STUDIO_EVENT_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { getDb } from '@closure/storage-engine/db';
import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import {
  isVisualStylePackAdultOnly,
  lookupProjectIdByDir,
  normalizeVisualPathKey,
} from '@closure/media-research/imageStudio/visualDualTrackGuard';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
  resolveSenderWatchedProjectDirSafe,
  type ResolveMainProjectRatingTrackOptions,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

const MAX_MIRRORED_PROJECTS = 16;
const MAX_CHAR_POINTS = 12;

const DEFAULT_NSFW_TAG_SET: ReadonlySet<string> = new Set(
  DEFAULT_NSFW_TAGS.map((tag) => normalizeNsfwWord(tag)).filter(Boolean),
);

export type LiveStudioDraftMirrorErrorCode =
  | 'SHOWCASE_SANDBOX_READONLY'
  | 'ADULT_CONTENT_BLOCKED_ON_ALL_AGES'
  | 'TAB_NOT_FOUND'
  | 'TAB_LIMIT_REACHED'
  | 'INVALID_PATCH_INPUT';

export class LiveStudioDraftMirrorError extends Error {
  readonly code: LiveStudioDraftMirrorErrorCode;
  readonly matchedTag?: string;

  constructor(code: LiveStudioDraftMirrorErrorCode, message: string, matchedTag?: string) {
    super(message);
    this.name = 'LiveStudioDraftMirrorError';
    this.code = code;
    if (matchedTag !== undefined) this.matchedTag = matchedTag;
  }
}

export interface UpsertLiveDraftOptions {
  readonly sender?: Pick<WebContents, 'id' | 'once'>;
  readonly nowMs?: number;
}

export interface ApplyAgentPatchOptions {
  readonly resolveRatingTrack?: (
    projectDir?: string | null,
    options?: ResolveMainProjectRatingTrackOptions,
  ) => EffectiveRatingTrackDecision;
  readonly ratingTrackOptions?: ResolveMainProjectRatingTrackOptions;
  readonly sendEvent?: (event: VisualStudioDraftPatchedEvent) => void;
  readonly nowMs?: number;
}

export interface ApplyAgentPatchResult {
  readonly ok: true;
  readonly event: VisualStudioDraftPatchedEvent;
  readonly snapshot: VisualStudioLiveDraftSnapshot;
  readonly activeTab: VisualStudioLiveTabSummary;
}

/** Strips NovelAI (`1.3::tag::`, `{{tag}}`, `[[tag]]`) & SD (`(tag:1.3)`) wrappers for tag matching. */
export function stripPromptWeightWrappers(rawTag: string): string {
  let s = rawTag.trim();
  let prev = '';
  while (s && s !== prev) {
    prev = s;
    const naiWeight = /^-?\d+(?:\.\d+)?::([\s\S]*?)::$/.exec(s);
    if (naiWeight?.[1] !== undefined) {
      s = naiWeight[1].trim();
      continue;
    }
    const sdWeight = /^\(([^()]+?):-?\d+(?:\.\d+)?\)$/.exec(s);
    if (sdWeight?.[1] !== undefined) {
      s = sdWeight[1].trim();
      continue;
    }
    if (
      (s.startsWith('{') && s.endsWith('}')) ||
      (s.startsWith('[') && s.endsWith(']')) ||
      (s.startsWith('(') && s.endsWith(')'))
    ) {
      s = s.slice(1, -1).trim();
    }
  }
  return s;
}

export function normalizePromptTagKey(rawTag: string): string {
  return normalizeNsfwWord(stripPromptWeightWrappers(rawTag)).replace(/\s+/g, ' ').trim();
}

function splitPromptTags(text: string): string[] {
  return text
    .split(/[,，\r\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Pure deterministic prompt merge helper:
 * - Full replacement when `patch.positive` is provided;
 * - Case/weight/underscore-insensitive removal for `patch.removeTags`;
 * - Deduplicated append for `patch.addTags`.
 */
export function applyPromptTagEdits(
  basePositive: string,
  patch?: Pick<VisualStudioDraftPatchFields, 'positive' | 'addTags' | 'removeTags'>,
): string {
  const seed = patch?.positive !== undefined ? patch.positive.trim() : basePositive;
  const hasTagOps = Boolean(
    (patch?.removeTags && patch.removeTags.length > 0) ||
      (patch?.addTags && patch.addTags.length > 0),
  );
  if (!hasTagOps) return seed;

  let tokens = splitPromptTags(seed);

  if (patch?.removeTags && patch.removeTags.length > 0) {
    const removeKeys = new Set(
      patch.removeTags.map((t) => normalizePromptTagKey(t)).filter(Boolean),
    );
    if (removeKeys.size > 0) {
      tokens = tokens.filter((token) => !removeKeys.has(normalizePromptTagKey(token)));
    }
  }

  if (patch?.addTags && patch.addTags.length > 0) {
    const existingKeys = new Set(tokens.map((t) => normalizePromptTagKey(t)).filter(Boolean));
    for (const rawAdd of patch.addTags) {
      const cleaned = rawAdd.trim();
      if (!cleaned) continue;
      const key = normalizePromptTagKey(cleaned);
      if (!key || existingKeys.has(key)) continue;
      existingKeys.add(key);
      tokens.push(cleaned);
    }
  }

  return tokens.join(', ');
}

function mergeCharPoints(
  existing: readonly VisualStudioLiveCharPoint[] | undefined,
  patches: readonly VisualStudioLiveCharPointPatch[],
): VisualStudioLiveCharPoint[] {
  const next: VisualStudioLiveCharPoint[] = existing ? existing.map((c) => ({ ...c })) : [];
  for (const patch of patches) {
    const targetId = patch.id?.trim();
    const existingIdx = targetId ? next.findIndex((c) => c.id === targetId) : -1;
    if (existingIdx >= 0) {
      const current = next[existingIdx]!;
      next[existingIdx] = {
        ...current,
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.cardId !== undefined ? { cardId: patch.cardId } : {}),
        ...(patch.genderTag !== undefined ? { genderTag: patch.genderTag } : {}),
        ...(patch.dna !== undefined ? { dna: patch.dna } : {}),
        ...(patch.outfit !== undefined ? { outfit: patch.outfit } : {}),
        ...(patch.x !== undefined ? { x: patch.x } : {}),
        ...(patch.y !== undefined ? { y: patch.y } : {}),
      };
      continue;
    }
    if (next.length >= MAX_CHAR_POINTS) continue;
    const generatedId = targetId || `char-${next.length + 1}`;
    next.push({
      id: generatedId,
      label: patch.label ?? `角色${next.length + 1}`,
      ...(patch.cardId !== undefined ? { cardId: patch.cardId } : {}),
      genderTag: patch.genderTag ?? '1girl',
      dna: patch.dna ?? '',
      outfit: patch.outfit ?? '',
      x: patch.x ?? 0.5,
      y: patch.y ?? 0.5,
    });
  }
  return next;
}

/**
 * Checks whether any positive/character/title field in an AI draft patch contains
 * NSFW or R18 content. Intentionally excludes `negative` prompt (exclusions).
 */
export function detectAdultContentInDraftPatch(
  payload: Pick<VisualStudioDraftPatchPayload, 'title' | 'patch'>,
): { blocked: boolean; matchedTag?: string } {
  const textFragments: string[] = [];
  const candidateTokens: string[] = [];

  if (payload.title) {
    textFragments.push(payload.title);
    candidateTokens.push(...splitPromptTags(payload.title));
  }
  const p = payload.patch;
  if (p) {
    if (p.positive) {
      textFragments.push(p.positive);
      candidateTokens.push(...splitPromptTags(p.positive));
    }
    if (p.addTags?.length) {
      textFragments.push(p.addTags.join(', '));
      for (const tag of p.addTags) {
        candidateTokens.push(...splitPromptTags(tag));
      }
    }
    if (p.sceneAtmosphere) {
      textFragments.push(p.sceneAtmosphere);
      candidateTokens.push(...splitPromptTags(p.sceneAtmosphere));
    }
    if (p.charPointsPatch?.length) {
      for (const charPatch of p.charPointsPatch) {
        for (const field of [charPatch.label, charPatch.dna, charPatch.outfit]) {
          if (field && field.trim()) {
            textFragments.push(field);
            candidateTokens.push(...splitPromptTags(field));
          }
        }
      }
    }
  }

  for (const rawToken of candidateTokens) {
    const normalized = normalizePromptTagKey(rawToken);
    if (normalized && DEFAULT_NSFW_TAG_SET.has(normalized)) {
      return { blocked: true, matchedTag: normalized };
    }
  }

  if (textFragments.length > 0) {
    const combinedText = textFragments.join('\n');
    if (
      detectConservativeRatingScope({
        name: payload.title,
        tags: candidateTokens.map((t) => stripPromptWeightWrappers(t)),
        text: combinedText,
      }) === 'adult_only'
    ) {
      return { blocked: true, matchedTag: 'r18/adult_only' };
    }
  }

  return { blocked: false };
}

function cloneTab(tab: VisualStudioLiveTabSummary): VisualStudioLiveTabSummary {
  return {
    ...tab,
    ...(tab.charPoints ? { charPoints: tab.charPoints.map((c) => ({ ...c })) } : {}),
  };
}

function cloneSnapshot(snapshot: VisualStudioLiveDraftSnapshot): VisualStudioLiveDraftSnapshot {
  return {
    projectPath: snapshot.projectPath,
    activeTabId: snapshot.activeTabId,
    tabs: snapshot.tabs.map(cloneTab),
  };
}

function createDefaultTab(tabId: string, title: string, nowMs: number): VisualStudioLiveTabSummary {
  return {
    tabId,
    title,
    activeNodeId: null,
    positive: '',
    negative: '',
    engine: 'novelai_v5_full',
    sizeKey: '832x1216',
    steps: 28,
    seed: null,
    sceneAtmosphere: '',
    updatedAt: nowMs,
  };
}

function applyFieldsToTab(
  base: VisualStudioLiveTabSummary,
  patch: VisualStudioDraftPatchFields | undefined,
  title: string | undefined,
  nowMs: number,
): VisualStudioLiveTabSummary {
  const nextPositive = applyPromptTagEdits(base.positive, patch);
  const nextCharPoints =
    patch?.charPointsPatch && patch.charPointsPatch.length > 0
      ? mergeCharPoints(base.charPoints, patch.charPointsPatch)
      : base.charPoints;

  return {
    ...base,
    ...(title !== undefined ? { title } : {}),
    positive: nextPositive,
    ...(patch?.negative !== undefined ? { negative: patch.negative } : {}),
    ...(patch?.sceneAtmosphere !== undefined ? { sceneAtmosphere: patch.sceneAtmosphere } : {}),
    ...(patch?.sizeKey !== undefined ? { sizeKey: patch.sizeKey } : {}),
    ...(patch?.steps !== undefined ? { steps: patch.steps } : {}),
    ...(patch?.engine !== undefined ? { engine: patch.engine } : {}),
    ...(nextCharPoints !== undefined ? { charPoints: nextCharPoints } : {}),
    ...(patch?.parentAssetId !== undefined ? { parentAssetId: patch.parentAssetId } : {}),
    ...(patch?.branchId !== undefined ? { branchId: patch.branchId } : {}),
    ...(patch?.sourceProposalId !== undefined ? { sourceProposalId: patch.sourceProposalId } : {}),
    updatedAt: nowMs,
  };
}

function hasNsfwTokenInStrings(texts: readonly (string | undefined | null)[]): boolean {
  for (const raw of texts) {
    if (!raw || !raw.trim()) continue;
    for (const token of splitPromptTags(raw)) {
      const key = normalizePromptTagKey(token);
      if (key && DEFAULT_NSFW_TAG_SET.has(key)) return true;
    }
  }
  return false;
}

function summarizeLockedStylePack(pack: VisualStylePack): VisualStudioLockedStylePackSummary {
  return {
    id: pack.packId,
    name: pack.name,
    artistString: pack.novelAiConfig.artistString,
    qualityPrefix: pack.novelAiConfig.qualityPrefix,
    eraAndMediumTags: [...pack.novelAiConfig.eraAndMediumTags],
    negativeGuardUc: pack.novelAiConfig.negativeGuardUc,
    naturalLanguageStyleGuide: {
      medium: pack.naturalLanguageStyleGuide.medium,
      lighting: pack.naturalLanguageStyleGuide.lighting,
      palette: pack.naturalLanguageStyleGuide.palette,
      brushworkAndTexture: pack.naturalLanguageStyleGuide.brushworkAndTexture,
      cameraLanguage: pack.naturalLanguageStyleGuide.cameraLanguage,
      avoidances: [...pack.naturalLanguageStyleGuide.avoidances],
    },
  };
}

/**
 * Pure read-only loader for the project's locked BookStyleKit summary (`assets/images/visual-style-packs.json`).
 * On all-ages projects (`!allowAdult`), any adult-marked or NSFW-tagged style pack is hidden Fail-Closed.
 */
export function readLockedStylePackSummaryForProject(
  projectDir: string,
  allowAdult: boolean,
): VisualStudioLockedStylePackSummary | undefined {
  if (!projectDir || !projectDir.trim()) return undefined;
  try {
    const safeProjectDir = path.resolve(projectDir.trim());
    assertSafePath(safeProjectDir);
    const storePath = path.join(safeProjectDir, 'assets', 'images', 'visual-style-packs.json');
    assertWithinProject(safeProjectDir, storePath);
    if (!fs.existsSync(storePath)) return undefined;
    const lst = fs.lstatSync(storePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return undefined;
    const raw = JSON.parse(fs.readFileSync(storePath, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return undefined;
    for (const item of raw) {
      const parsed = visualStylePackSchema.safeParse(item);
      if (!parsed.success || parsed.data.lockedForBook !== true) continue;
      const pack = parsed.data;
      if (!allowAdult) {
        if (isVisualStylePackAdultOnly(pack)) return undefined;
        if (
          hasNsfwTokenInStrings([
            pack.name,
            pack.description,
            pack.novelAiConfig.artistString,
            pack.novelAiConfig.qualityPrefix,
            ...pack.novelAiConfig.eraAndMediumTags,
            pack.naturalLanguageStyleGuide.medium,
            pack.naturalLanguageStyleGuide.lighting,
            pack.naturalLanguageStyleGuide.palette,
            pack.naturalLanguageStyleGuide.brushworkAndTexture,
            pack.naturalLanguageStyleGuide.cameraLanguage,
          ])
        ) {
          return undefined;
        }
      }
      return summarizeLockedStylePack(pack);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function asNonEmptyString(val: unknown): string | undefined {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : undefined;
}

/**
 * Pure read-only loader for the latest generated visual assets from `closure_visual_assets` (`metadata_json`).
 * On all-ages projects (`!allowAdult`), rows with `rating_scope === 'adult_only'` or adult metadata are strictly excluded.
 */
export function readRecentVisualAssetsForProject(
  projectDir: string,
  allowAdult: boolean,
  limit = 5,
): VisualStudioRecentAssetSummary[] {
  if (!projectDir || !projectDir.trim()) return [];
  const cappedLimit = Math.max(1, Math.min(20, Math.floor(limit)));
  try {
    const projectId = lookupProjectIdByDir(projectDir);
    if (!projectId) return [];
    const db = getDb();
    if (!db || typeof db.prepare !== 'function') return [];
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'closure_visual_assets' LIMIT 1",
      )
      .get();
    if (!hasTable) return [];

    const sql = allowAdult
      ? 'SELECT asset_id, relative_path, seed, rating_scope, metadata_json, created_at FROM closure_visual_assets WHERE project_id = ? AND deleted_at IS NULL ORDER BY created_at DESC, asset_id ASC LIMIT ?'
      : "SELECT asset_id, relative_path, seed, rating_scope, metadata_json, created_at FROM closure_visual_assets WHERE project_id = ? AND deleted_at IS NULL AND rating_scope = 'general' ORDER BY created_at DESC, asset_id ASC LIMIT ?";

    const rows = db.prepare(sql).all(projectId, cappedLimit) as Array<Record<string, unknown>>;
    const results: VisualStudioRecentAssetSummary[] = [];
    for (const row of rows) {
      if (!allowAdult && row.rating_scope === 'adult_only') continue;
      let meta: Record<string, unknown> = {};
      if (typeof row.metadata_json === 'string' && row.metadata_json.trim().length > 0) {
        try {
          const parsed = JSON.parse(row.metadata_json) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            meta = parsed as Record<string, unknown>;
          }
        } catch {
          meta = {};
        }
      }
      if (!allowAdult && (meta.ratingScope === 'adult_only' || meta.rail === 'adult_only')) {
        continue;
      }
      const prompt = asNonEmptyString(meta.compiledPrompt) ?? asNonEmptyString(meta.prompt);
      const negativePrompt = asNonEmptyString(meta.negativePrompt);
      const label = asNonEmptyString(meta.label) ?? asNonEmptyString(meta.title);
      const model = asNonEmptyString(meta.model) ?? asNonEmptyString(meta.engine);
      const branchId = asNonEmptyString(meta.branchId);
      const seed =
        typeof row.seed === 'number' ? row.seed : typeof meta.seed === 'number' ? meta.seed : null;
      if (
        !allowAdult &&
        (hasNsfwTokenInStrings([label, prompt]) ||
          (prompt && detectConservativeRatingScope({ name: label, text: prompt }) === 'adult_only'))
      ) {
        continue;
      }
      results.push({
        assetId: String(row.asset_id),
        relativePath: String(row.relative_path),
        ...(label !== undefined ? { label } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(negativePrompt !== undefined ? { negativePrompt } : {}),
        ...(seed !== null ? { seed } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(branchId !== undefined ? { branchId } : {}),
        createdAt: String(row.created_at),
      });
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Broadcasts `visual-studio:draft-patched` strictly to non-destroyed Electron windows
 * whose active watched project matches `event.projectPath`.
 */
export function broadcastVisualStudioDraftPatched(event: VisualStudioDraftPatchedEvent): void {
  if (!BrowserWindow || typeof BrowserWindow.getAllWindows !== 'function') return;
  let windows: BrowserWindow[];
  try {
    windows = BrowserWindow.getAllWindows();
  } catch {
    return;
  }
  const targetKey = normalizeVisualPathKey(event.projectPath);
  for (const win of windows) {
    try {
      if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) continue;
      const wc = win.webContents;
      if (!wc || typeof wc.isDestroyed !== 'function' || wc.isDestroyed()) continue;
      const watchedRaw = resolveSenderWatchedProjectDirSafe(wc.id);
      if (!watchedRaw) continue;
      if (normalizeVisualPathKey(watchedRaw) !== targetKey) continue;
      wc.send(VISUAL_STUDIO_EVENT_CHANNELS.draftPatched, event);
    } catch {
      // Best-effort per-window push
    }
  }
}

export class LiveStudioDraftMirror {
  private readonly snapshots = new Map<string, VisualStudioLiveDraftSnapshot>();
  private readonly senderProjectKey = new Map<number, string>();
  private readonly attachedSenders = new Set<number>();

  private keyOf(projectPath: string): string {
    return normalizeVisualPathKey(path.resolve(projectPath.trim()));
  }

  private evictOldestIfNeeded(incomingKey: string): void {
    if (this.snapshots.has(incomingKey)) {
      // Refresh LRU insertion order
      const existing = this.snapshots.get(incomingKey)!;
      this.snapshots.delete(incomingKey);
      this.snapshots.set(incomingKey, existing);
      return;
    }
    while (this.snapshots.size >= MAX_MIRRORED_PROJECTS) {
      const oldestKey = this.snapshots.keys().next().value;
      if (oldestKey === undefined) break;
      this.snapshots.delete(oldestKey);
    }
  }

  upsertSnapshot(
    rawSnapshot: VisualStudioLiveDraftSnapshot,
    options?: UpsertLiveDraftOptions,
  ): VisualStudioSyncLiveDraftResult {
    const parsed = visualStudioLiveDraftSnapshotSchema.parse(rawSnapshot);
    const normalizedPath = path.resolve(parsed.projectPath.trim());
    const key = this.keyOf(normalizedPath);
    const syncedAt = options?.nowMs ?? Date.now();

    if (options?.sender) {
      const senderId = options.sender.id;
      const previousKey = this.senderProjectKey.get(senderId);
      this.senderProjectKey.set(senderId, key);
      if (previousKey && previousKey !== key) {
        const stillOwnedByAnother = [...this.senderProjectKey.values()].includes(previousKey);
        if (!stillOwnedByAnother) this.snapshots.delete(previousKey);
      }
      if (!this.attachedSenders.has(senderId) && typeof options.sender.once === 'function') {
        this.attachedSenders.add(senderId);
        options.sender.once('destroyed', () => {
          this.attachedSenders.delete(senderId);
          const ownedKey = this.senderProjectKey.get(senderId);
          this.senderProjectKey.delete(senderId);
          if (ownedKey) {
            const stillOwnedByAnother = [...this.senderProjectKey.values()].includes(ownedKey);
            if (!stillOwnedByAnother) this.snapshots.delete(ownedKey);
          }
        });
      }
    }

    const tabs = parsed.tabs.slice(0, VISUAL_STUDIO_LIVE_MAX_TABS).map(cloneTab);
    const activeTabId = tabs.some((t) => t.tabId === parsed.activeTabId)
      ? parsed.activeTabId
      : (tabs[0]?.tabId ?? parsed.activeTabId);

    this.evictOldestIfNeeded(key);
    this.snapshots.set(key, {
      projectPath: normalizedPath,
      activeTabId,
      tabs,
    });

    return {
      ok: true,
      projectPath: normalizedPath,
      activeTabId,
      tabCount: tabs.length,
      syncedAt,
    };
  }

  getSnapshot(projectPath: string): VisualStudioLiveDraftSnapshot | null {
    if (!projectPath || !projectPath.trim()) return null;
    const found = this.snapshots.get(this.keyOf(projectPath));
    return found ? cloneSnapshot(found) : null;
  }

  clearProject(projectPath: string): boolean {
    if (!projectPath || !projectPath.trim()) return false;
    const key = this.keyOf(projectPath);
    for (const [senderId, mappedKey] of [...this.senderProjectKey.entries()]) {
      if (mappedKey === key) this.senderProjectKey.delete(senderId);
    }
    return this.snapshots.delete(key);
  }

  clearAll(): void {
    this.snapshots.clear();
    this.senderProjectKey.clear();
  }

  applyAgentPatch(
    rawPayload: VisualStudioDraftPatchPayload,
    options?: ApplyAgentPatchOptions,
  ): ApplyAgentPatchResult {
    const parsed = visualStudioDraftPatchPayloadSchema.parse(rawPayload);
    const normalizedPath = path.resolve(parsed.projectPath.trim());

    // Gate 1: 00000 Showcase Sandbox Fail-Closed write block
    if (
      isShowcaseSandboxTarget({
        projectPath: normalizedPath,
        projectDir: normalizedPath,
      })
    ) {
      throw new LiveStudioDraftMirrorError(
        'SHOWCASE_SANDBOX_READONLY',
        '00000 示范书为只读沙盒，严禁通过 AI 工具修改生图提示词草稿。',
      );
    }

    // Gate 2: All-Ages / EffectiveRatingTrack Fail-Closed NSFW/R18 block
    const resolveTrack = options?.resolveRatingTrack ?? resolveProjectEffectiveRatingTrack;
    const ratingDecision = resolveTrack(normalizedPath, options?.ratingTrackOptions);
    if (!ratingDecision.allowAdult) {
      const adultHit = detectAdultContentInDraftPatch(parsed);
      if (adultHit.blocked) {
        throw new LiveStudioDraftMirrorError(
          'ADULT_CONTENT_BLOCKED_ON_ALL_AGES',
          `当前项目处于全龄轨道（${ratingDecision.track}），严禁向生图草稿写入 R18/NSFW 词条${adultHit.matchedTag ? `（命中：${adultHit.matchedTag}）` : ''}。`,
          adultHit.matchedTag,
        );
      }
    }

    const key = this.keyOf(normalizedPath);
    const nowMs = options?.nowMs ?? Date.now();
    const existing = this.snapshots.get(key);
    let snapshot: VisualStudioLiveDraftSnapshot;
    let targetTab: VisualStudioLiveTabSummary;

    if (parsed.action === 'switch_tab') {
      if (!existing || existing.tabs.length === 0) {
        throw new LiveStudioDraftMirrorError(
          'TAB_NOT_FOUND',
          '当前项目尚未同步任何生图标签页，无法切换标签。',
        );
      }
      const selector = parsed.targetTabId?.trim() || parsed.title?.trim();
      const matched = selector
        ? existing.tabs.find((t) => t.tabId === selector || t.title === selector)
        : undefined;
      if (!matched) {
        throw new LiveStudioDraftMirrorError(
          'TAB_NOT_FOUND',
          `未找到目标标签页「${selector ?? ''}」，请先用 action="read" 查看已打开的标签列表。`,
        );
      }
      snapshot = {
        projectPath: normalizedPath,
        activeTabId: matched.tabId,
        tabs: existing.tabs.map(cloneTab),
      };
      targetTab = cloneTab(matched);
    } else if (parsed.action === 'create_tab') {
      const currentTabs = existing ? existing.tabs.map(cloneTab) : [];
      if (currentTabs.length >= VISUAL_STUDIO_LIVE_MAX_TABS) {
        throw new LiveStudioDraftMirrorError(
          'TAB_LIMIT_REACHED',
          `生图标签页已达上限（${VISUAL_STUDIO_LIVE_MAX_TABS} 个），请先关闭不用的标签后再新建。`,
        );
      }
      const requestedId = parsed.targetTabId?.trim();
      const tabId =
        requestedId && !currentTabs.some((t) => t.tabId === requestedId)
          ? requestedId
          : `tab-ai-${randomUUID().slice(0, 8)}`;
      const baseTab =
        existing?.tabs.find((t) => t.tabId === existing.activeTabId) ?? currentTabs[0];
      const newTitle = parsed.title?.trim() || `AI 方案 ${currentTabs.length + 1}`;
      const seededBase = baseTab
        ? {
            ...cloneTab(baseTab),
            tabId,
            title: newTitle,
            activeNodeId: null,
            updatedAt: nowMs,
          }
        : createDefaultTab(tabId, newTitle, nowMs);
      targetTab = applyFieldsToTab(seededBase, parsed.patch, newTitle, nowMs);
      snapshot = {
        projectPath: normalizedPath,
        activeTabId: targetTab.tabId,
        tabs: [...currentTabs, cloneTab(targetTab)],
      };
    } else {
      // action === 'patch'
      const currentTabs = existing ? existing.tabs.map(cloneTab) : [];
      if (currentTabs.length === 0) {
        const defaultTabId = parsed.targetTabId?.trim() || 'tab-1';
        const seeded = createDefaultTab(defaultTabId, parsed.title?.trim() || '默认画布', nowMs);
        targetTab = applyFieldsToTab(seeded, parsed.patch, parsed.title, nowMs);
        snapshot = {
          projectPath: normalizedPath,
          activeTabId: targetTab.tabId,
          tabs: [cloneTab(targetTab)],
        };
      } else {
        const resolvedTargetId = parsed.targetTabId?.trim() || existing!.activeTabId;
        const idx = currentTabs.findIndex((t) => t.tabId === resolvedTargetId);
        if (idx < 0) {
          throw new LiveStudioDraftMirrorError(
            'TAB_NOT_FOUND',
            `未找到目标标签页「${resolvedTargetId}」，请先用 action="read" 核对 tabId。`,
          );
        }
        const updated = applyFieldsToTab(currentTabs[idx]!, parsed.patch, parsed.title, nowMs);
        currentTabs[idx] = cloneTab(updated);
        targetTab = cloneTab(updated);
        snapshot = {
          projectPath: normalizedPath,
          activeTabId: existing!.activeTabId,
          tabs: currentTabs,
        };
      }
    }

    this.evictOldestIfNeeded(key);
    this.snapshots.set(key, cloneSnapshot(snapshot));

    const event: VisualStudioDraftPatchedEvent = {
      patchId: `vs-patch-${randomUUID().slice(0, 12)}`,
      appliedAt: nowMs,
      projectPath: normalizedPath,
      targetTabId: targetTab.tabId,
      action: parsed.action,
      ...(parsed.title !== undefined ? { title: parsed.title } : {}),
      summary: parsed.summary,
      ...(parsed.patch !== undefined ? { patch: parsed.patch } : {}),
      tab: cloneTab(targetTab),
    };

    if (options?.sendEvent) {
      options.sendEvent(event);
    } else {
      broadcastVisualStudioDraftPatched(event);
    }

    return {
      ok: true,
      event,
      snapshot: cloneSnapshot(snapshot),
      activeTab: cloneTab(targetTab),
    };
  }
}

export const liveStudioDraftMirror = new LiveStudioDraftMirror();
