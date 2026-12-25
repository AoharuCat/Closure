import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import type { WorkflowRuntime } from '@closure/desktop-agent';
import {
  resolveChapterIdForEpisode,
  sealSettingMdLockedSections,
  type BlindRefVaultHandle,
  type ResolvableChapter,
  type ResolvableEpisode,
} from '@closure/shared-contracts';
import type {
  StorySyncSettingMdPatchFailure,
  StorySyncSettingMdPatchProposal,
} from '@closure/story-sync';
import { markChapterDerivationStale } from '../../db/chapterDerivationState';
import { resolveNarrativeOrderMap } from '../../db/projectLedgerTemporal';
import {
  loadReadonlyTemporalFactsForLag,
  loadReadonlyWorldPatchesForChainArtifact,
} from '../../db/projectLedgerTemporalLag';
import { getProject } from '../../db/projectRepository';
import {
  hasDocumentAdultFrontmatter,
  hasDocumentAuthorOnlyFrontmatter,
  isSettingAuthorOnly,
  isSettingWholeDocLocked,
  parseSettingMd,
  resolveSettingMdRatingScope,
} from '../../db/settingMd';
import { listSettingMdFiles } from '../../db/settingMdPaths';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '../../core/showcaseExecutionPolicy';
import { stripRestrictedTextBlocks } from '../../core/restrictedBlockSanitizer';
import { findForbiddenUpdateMetaKey } from './settingMdSurgicalGuardBridge';
import {
  captureStorySyncBaselinesFromDisk,
  mergeSettingMdPatchWithAuthorPreserve,
  recordStorySyncProjectDocBaseline,
  recordStorySyncSettingMdBaseline,
} from './storySyncAuthorPreserve';

export interface ShellBlindSettingDoc {
  readonly settingId: string;
  readonly type?: string;
  readonly tags?: readonly string[];
  readonly linkedEntities?: readonly string[];
  readonly lockedTokenCount: number;
  readonly writableCharCount: number;
  readonly content: string;
}

export interface PreparedShellBlindSettingDocs {
  readonly docs: readonly ShellBlindSettingDoc[];
  readonly handles: ReadonlyMap<string, BlindRefVaultHandle>;
  readonly wholeDocLockedIds: ReadonlySet<string>;
}

export interface StorySyncWatermarkSkipLike {
  readonly field?: string;
  readonly reason?: string;
  readonly blocked?: boolean;
}

export interface StorySyncWatermarkBlockerInput {
  readonly ok?: boolean;
  readonly failedSettingMdPatches?: readonly unknown[] | null;
  readonly skipped?: readonly StorySyncWatermarkSkipLike[] | null;
  readonly sourceMutationUncertain?: boolean;
  readonly storySync?: {
    readonly runId?: string;
    readonly failedSettingMdPatches?: readonly unknown[] | null;
  } | null;
}

interface ShellRawDocVaultEntry {
  readonly raw: string;
  readonly filePath: string;
  readonly allowAdult: boolean;
  readonly projectPath: string;
}

const SHELL_RAW_DOC_VAULT = new WeakMap<
  PreparedShellBlindSettingDocs,
  ReadonlyMap<string, ShellRawDocVaultEntry>
>();

const DEFAULT_MAX_DOCS = 12;
const DEFAULT_MAX_TOTAL_CHARS = 24_000;
const ADULT_ONLY_STRIP_OPTS = { stripAuthorOnly: false, stripAdultOnly: true } as const;
const BLOCKER_SKIP_REASON_RE =
  /locked|被锁|护栏|guard|setting_md|dual-track|未确认|写盘失败|write failed|frontmatter_span_forbidden|locked_section_violation|coverage_ratio_exceeded|overlapping_patch_ranges|token_|conflict_needs_review/i;

function hasInlineAdultBlock(body: string): boolean {
  if (!body) return false;
  const normalized = body.replace(/\r\n/g, '\n');
  const baseline = normalized.replace(/\n{3,}/g, '\n\n').trim();
  return stripRestrictedTextBlocks(normalized, ADULT_ONLY_STRIP_OPTS) !== baseline;
}

/**
 * Pure watermark-conservation predicate: returns `true` when any setting-md patch failed/was
 * blocked by section-lock or surgical guards, any source mutation is uncertain, or any critical
 * write/lock blocker occurred. Callers MUST NOT clear `chapter_derivation_state.stale` or
 * `closure_chapter_summary.degradedNote` when this returns `true`.
 */
export function hasStorySyncWatermarkBlocker(
  input: StorySyncWatermarkBlockerInput | null | undefined,
): boolean {
  if (!input) return false;
  if (input.ok === false) return true;
  if (input.sourceMutationUncertain === true) return true;
  if (Array.isArray(input.failedSettingMdPatches) && input.failedSettingMdPatches.length > 0) {
    return true;
  }
  if (
    Array.isArray(input.storySync?.failedSettingMdPatches) &&
    input.storySync.failedSettingMdPatches.length > 0
  ) {
    return true;
  }
  if (Array.isArray(input.skipped)) {
    for (const entry of input.skipped) {
      if (!entry) continue;
      if (entry.blocked === true) return true;
      if (typeof entry.reason === 'string' && BLOCKER_SKIP_REASON_RE.test(entry.reason)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Explicitly keeps `chapter_derivation_state.stale = 1` when a story-sync guard/lock blocker
 * prevents full settlement. Never clears `degradedNote` and never advances index hashes.
 */
export function preserveChapterStaleOnStorySyncBlocker(
  projectPath: string,
  chapterId: string,
  reason = 'story-sync-guard-blocked',
): boolean {
  try {
    return markChapterDerivationStale(projectPath, chapterId, { reason });
  } catch {
    return false;
  }
}

/**
 * Scans `<projectPath>/settings/*.md` for shell-side `runStorySync`: enforces `AUTHOR_ONLY` and
 * `!allowAdult` isolation strictly before `LOCKED`, then seals locked sections into WeakMap tokens.
 */
export function prepareBlindSettingDocsForShellStorySync(
  projectPath: string | undefined,
  allowAdult: boolean,
  options?: { readonly maxDocs?: number; readonly maxTotalChars?: number },
): PreparedShellBlindSettingDocs {
  const handles = new Map<string, BlindRefVaultHandle>();
  const rawDocs = new Map<string, ShellRawDocVaultEntry>();
  const wholeDocLockedIds = new Set<string>();
  const docs: ShellBlindSettingDoc[] = [];

  const finalize = (): PreparedShellBlindSettingDocs => {
    const prepared: PreparedShellBlindSettingDocs = { docs, handles, wholeDocLockedIds };
    SHELL_RAW_DOC_VAULT.set(prepared, rawDocs);
    return prepared;
  };

  if (!projectPath || isShowcaseSandboxTarget({ projectDir: projectPath })) {
    return finalize();
  }
  captureStorySyncBaselinesFromDisk(projectPath, { settingMd: false });

  let files: ReturnType<typeof listSettingMdFiles>;
  try {
    files = listSettingMdFiles(projectPath);
  } catch {
    return finalize();
  }

  const maxDocs = options?.maxDocs ?? DEFAULT_MAX_DOCS;
  const maxTotalChars = options?.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  let totalChars = 0;

  for (const entry of files) {
    if (docs.length >= maxDocs) break;
    if (!entry.settingId || handles.has(entry.settingId) || !existsSync(entry.filePath)) continue;
    let raw: string;
    try {
      raw = readFileSync(entry.filePath, 'utf8');
    } catch {
      continue;
    }

    const { frontmatter, body } = parseSettingMd(raw);
    // AUTHOR_ONLY and ADULT_ONLY checks strictly precede LOCKED handling.
    if (isSettingAuthorOnly(frontmatter) || hasDocumentAuthorOnlyFrontmatter(raw)) continue;
    if (!allowAdult) {
      const ratingScope = hasDocumentAdultFrontmatter(raw)
        ? 'adult_only'
        : resolveSettingMdRatingScope(frontmatter, body, entry.filePath);
      if (ratingScope === 'adult_only' || hasInlineAdultBlock(body)) continue;
    }

    const wholeDocLocked = isSettingWholeDocLocked(frontmatter);
    const handle = sealSettingMdLockedSections(raw, {
      docId: entry.settingId,
      wholeDocLocked,
    });
    if (totalChars + handle.maskedDocument.length > maxTotalChars && docs.length > 0) {
      break;
    }
    totalChars += handle.maskedDocument.length;
    handles.set(entry.settingId, handle);
    rawDocs.set(entry.settingId, { raw, filePath: entry.filePath, allowAdult, projectPath });
    recordStorySyncSettingMdBaseline(projectPath, entry.settingId, raw);
    if (wholeDocLocked) wholeDocLockedIds.add(entry.settingId);
    docs.push({
      settingId: entry.settingId,
      ...(frontmatter.type ? { type: frontmatter.type } : {}),
      ...(frontmatter.tags ? { tags: frontmatter.tags } : {}),
      ...(frontmatter.linked_entities ? { linkedEntities: frontmatter.linked_entities } : {}),
      lockedTokenCount: handle.tokenCount,
      writableCharCount: handle.writableCharCount,
      content: handle.maskedDocument,
    });
  }

  return finalize();
}

export function verifyShellStorySyncSettingMdPatches(
  prepared: PreparedShellBlindSettingDocs,
  proposals: readonly StorySyncSettingMdPatchProposal[] | undefined,
  priorFailures?: readonly StorySyncSettingMdPatchFailure[],
): {
  readonly settingMdPatches: StorySyncSettingMdPatchProposal[];
  readonly failedSettingMdPatches: StorySyncSettingMdPatchFailure[];
} {
  const settingMdPatches: StorySyncSettingMdPatchProposal[] = [];
  const failedSettingMdPatches: StorySyncSettingMdPatchFailure[] = [...(priorFailures ?? [])];
  if (!proposals || proposals.length === 0) {
    return { settingMdPatches, failedSettingMdPatches };
  }

  const rawDocs = SHELL_RAW_DOC_VAULT.get(prepared);
  for (const proposal of proposals) {
    const handle = prepared.handles.get(proposal.settingId);
    const vaultEntry = rawDocs?.get(proposal.settingId);
    if (!handle || vaultEntry === undefined) {
      failedSettingMdPatches.push({
        settingId: proposal.settingId,
        code: 'setting_doc_unavailable',
        reason: `Target setting document "${proposal.settingId}" is not available in this sync context`,
      });
      continue;
    }
    const forbiddenMeta = findForbiddenUpdateMetaKey(proposal.actions);
    if (forbiddenMeta) {
      failedSettingMdPatches.push({
        settingId: proposal.settingId,
        code: 'frontmatter_span_forbidden',
        reason: `update_meta cannot modify protected frontmatter key "${forbiddenMeta.key}"`,
        failedIndex: forbiddenMeta.index,
      });
      continue;
    }
    let currentDiskRaw = vaultEntry.raw;
    if (existsSync(vaultEntry.filePath)) {
      try {
        currentDiskRaw = readFileSync(vaultEntry.filePath, 'utf8');
      } catch {
        currentDiskRaw = vaultEntry.raw;
      }
    }
    const guardResult = mergeSettingMdPatchWithAuthorPreserve({
      settingId: proposal.settingId,
      baseRaw: vaultEntry.raw,
      currentDiskRaw,
      actions: proposal.actions,
      wholeDocLocked: prepared.wholeDocLockedIds.has(proposal.settingId),
      existingHandle: handle,
      mode: 'strict',
      allowAdult: vaultEntry.allowAdult,
    });
    if (!guardResult.ok) {
      failedSettingMdPatches.push({
        settingId: proposal.settingId,
        code: guardResult.code ?? 'author_edit_conflict_needs_review',
        reason: guardResult.reason ?? '[CONFLICT_NEEDS_REVIEW]',
        ...(guardResult.failedIndex !== undefined ? { failedIndex: guardResult.failedIndex } : {}),
      });
      continue;
    }
    if (guardResult.status === 'preserved') {
      recordStorySyncSettingMdBaseline(vaultEntry.projectPath, proposal.settingId, currentDiskRaw);
    }
    settingMdPatches.push({
      ...proposal,
      actions: [...(guardResult.actions ?? proposal.actions)],
    });
  }

  return { settingMdPatches, failedSettingMdPatches };
}

const wrappedTemporalChainRuntimes = new WeakSet<object>();

function readProjectChapterContextReadOnly(
  projectPath: string,
  episodeId: string | undefined,
  explicitChapterId: string | undefined,
): { readonly targetChapterId?: string; readonly orderedChapterIds?: readonly string[] } {
  try {
    const yamlPath = path.join(projectPath, 'project.yaml');
    if (!existsSync(yamlPath)) {
      return explicitChapterId ? { targetChapterId: explicitChapterId } : {};
    }
    const raw = readFileSync(yamlPath, 'utf8').replace(/^\uFEFF/, '');
    const doc = yaml.parse(raw) as Record<string, unknown> | null;
    if (!doc || typeof doc !== 'object') {
      return explicitChapterId ? { targetChapterId: explicitChapterId } : {};
    }
    if (!isShowcaseSandboxTarget({ projectDir: projectPath })) {
      recordStorySyncProjectDocBaseline(projectPath, doc);
    }
    const rawChapters = (doc.novel as { chapters?: unknown } | undefined)?.chapters;
    const chapters: ResolvableChapter[] = Array.isArray(rawChapters)
      ? rawChapters
          .filter((ch): ch is Record<string, unknown> => Boolean(ch && typeof ch === 'object'))
          .filter((ch) => typeof ch.id === 'string' && ch.id.trim().length > 0)
          .map((ch) => ({
            id: (ch.id as string).trim(),
            ...(typeof ch.sort_order === 'number' ? { sort_order: ch.sort_order } : {}),
          }))
      : [];
    const sortedChapters = [...chapters].sort(
      (a, b) =>
        (a.sort_order ?? Number.MAX_SAFE_INTEGER) - (b.sort_order ?? Number.MAX_SAFE_INTEGER),
    );
    const orderedChapterIds = sortedChapters.map((c) => c.id);
    let targetChapterId = explicitChapterId;
    if (!targetChapterId && episodeId && Array.isArray(doc.episode_outlines)) {
      const episodes: ResolvableEpisode[] = doc.episode_outlines
        .filter((ep): ep is Record<string, unknown> => Boolean(ep && typeof ep === 'object'))
        .filter((ep) => typeof ep.id === 'string' && typeof ep.index === 'number')
        .map((ep) => ({ id: ep.id as string, index: ep.index as number }));
      targetChapterId = resolveChapterIdForEpisode(episodes, sortedChapters, episodeId);
    }
    return {
      ...(targetChapterId ? { targetChapterId } : {}),
      ...(orderedChapterIds.length > 0 ? { orderedChapterIds } : {}),
    };
  } catch {
    return explicitChapterId ? { targetChapterId: explicitChapterId } : {};
  }
}

/**
 * Installs a strictly read-only chain-artifact pre-injector on `runtime.runChapterChain` that
 * populates `initialArtifacts['temporal_facts_snapshot']` from `project_temporal_facts` when
 * non-empty. Never creates `project.sqlite` (safe on `00000` sandboxes) and physically filters
 * `adult_only` facts under all-ages tracks.
 */
export function installTemporalFactsChainArtifactInjector(
  runtime: Pick<WorkflowRuntime, 'runChapterChain' | 'getSession'> | null | undefined,
): void {
  if (!runtime || typeof runtime !== 'object') return;
  if (typeof runtime.runChapterChain !== 'function') return;
  if (wrappedTemporalChainRuntimes.has(runtime)) return;

  const originalRunChapterChain = runtime.runChapterChain.bind(runtime);
  const wrappedRunChapterChain: WorkflowRuntime['runChapterChain'] = async (
    parentSessionId,
    initialArtifacts,
    options,
  ) => {
    const isResumeWithEmptyArtifacts =
      Boolean(options?.resume?.fromSnapshot || options?.redo) &&
      (!initialArtifacts || Object.keys(initialArtifacts).length === 0);

    let enrichedArtifacts = initialArtifacts;
    if (
      !isResumeWithEmptyArtifacts &&
      initialArtifacts &&
      typeof initialArtifacts === 'object' &&
      (initialArtifacts as Record<string, unknown>).temporal_facts_snapshot === undefined
    ) {
      try {
        const session =
          typeof runtime.getSession === 'function'
            ? runtime.getSession(parentSessionId)
            : undefined;
        const projectPath = session?.projectPath;
        if (projectPath) {
          const rec = initialArtifacts as Record<string, unknown>;
          const briefInput =
            rec.chapter_brief_input && typeof rec.chapter_brief_input === 'object'
              ? (rec.chapter_brief_input as Record<string, unknown>)
              : undefined;
          const episodeId =
            typeof briefInput?.episodeId === 'string' && briefInput.episodeId.trim()
              ? briefInput.episodeId.trim()
              : undefined;
          const rawChapterId =
            typeof briefInput?.chapterId === 'string' && briefInput.chapterId.trim()
              ? briefInput.chapterId.trim()
              : typeof rec.chapterId === 'string' && rec.chapterId.trim()
                ? rec.chapterId.trim()
                : undefined;
          const chapterCtx = readProjectChapterContextReadOnly(
            projectPath,
            episodeId,
            rawChapterId,
          );
          const isSandbox = isShowcaseSandboxTarget({ projectDir: projectPath });
          if (!isSandbox) captureStorySyncBaselinesFromDisk(projectPath, { projectDoc: false });
          const allowAdult = isSandbox
            ? false
            : resolveProjectEffectiveRatingTrack(projectPath, {
                targetEpisodeId: episodeId,
                targetChapterId: chapterCtx.targetChapterId,
              }).allowAdult;
          let projectId: string | undefined;
          if (!isSandbox) {
            try {
              projectId = getProject(path.resolve(projectPath))?.projectId;
            } catch {
              projectId = undefined;
            }
          }
          const facts = loadReadonlyTemporalFactsForLag({
            projectPath,
            projectId,
            allowAdult,
            targetChapterId: chapterCtx.targetChapterId,
            orderedChapterIds: chapterCtx.orderedChapterIds,
          });
          if (facts.length > 0) {
            enrichedArtifacts = { ...initialArtifacts, temporal_facts_snapshot: facts };
          } else if (!isSandbox && rec.world_patches_snapshot === undefined) {
            const targetOrdinal =
              chapterCtx.targetChapterId && chapterCtx.orderedChapterIds?.length
                ? resolveNarrativeOrderMap(chapterCtx.orderedChapterIds).get(
                    chapterCtx.targetChapterId,
                  )
                : undefined;
            const patches = loadReadonlyWorldPatchesForChainArtifact({
              projectPath,
              projectId,
              allowAdult,
              targetOrdinal,
              targetChapterId: chapterCtx.targetChapterId,
              orderedChapterIds: chapterCtx.orderedChapterIds,
              isSandbox,
            });
            if (patches.length > 0) {
              enrichedArtifacts = {
                ...initialArtifacts,
                world_patches_snapshot: {
                  version: 1 as const,
                  source: 'central_world_db' as const,
                  allowAdult,
                  ...(targetOrdinal !== undefined ? { targetOrdinal } : {}),
                  patches,
                },
              };
            }
          }
        }
      } catch {
        // Best-effort read-only pre-injection never blocks chapter chain startup.
      }
    }

    return originalRunChapterChain(parentSessionId, enrichedArtifacts, options);
  };

  runtime.runChapterChain = wrappedRunChapterChain;
  wrappedTemporalChainRuntimes.add(runtime);
}
