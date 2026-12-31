import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type * as SC from '@closure/shared-contracts';
import {
  FOCUSED_REPAIR_MAX_RETRIES,
  foldPathForDenyOrKey,
  shouldExcludeChapterFromTrack,
} from '@closure/shared-contracts';
import {
  readChapterSourceChecked,
  resolveEpisodeMetaForChapter,
  type ChapterSourceReadOutcome,
} from '../../db/chapterChunkIndexer';
import * as repairRepo from '../../db/focusedStateRepairRepository';
import { registerProjectDbCloseHook } from '@closure/storage-engine/db/projectDatabase';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { syncUndercurrentSupersessionWithAmendments } from '../../db/worldSimV2Repository';
import { collectAdultProjectEpisodeIds } from '../../db/worldStateRepository';
import { scheduleBestEffortSdkNwmPostWriteRefresh } from '../../graphRag/applicationProduction';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import { resolveDefaultNativeModelRef } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import { buildProjectChapterTrackMap } from '@closure/shell-core/core/showcaseExecutionPolicy';
import * as sanitizer from '@closure/shell-core/core/restrictedBlockSanitizer';
import { sendWorldChanged } from '@closure/shell-core/core/worldNotify';
import { runRoutedNativeOneShot } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import * as dryRunMod from './focusedStateRepairDryRun';

export const FOCUSED_REPAIR_PROPOSAL_TTL_MS = 15 * 60 * 1000;
export const FOCUSED_REPAIR_UNDO_TTL_MS = 30 * 60 * 1000;
const MAX_PER_PROJECT = 16;
const MAX_GLOBAL = 64;
const RATING_BLOCKED = '当前分级轨不允许访问或校正此章节状态';
const STRICT_BOTH = { stripAuthorOnly: true, stripAdultOnly: true } as const;
const ONESHOT_BASE = {
  source: 'focused-repair',
  thinkingLevel: undefined,
  fallbacks: undefined,
  onDelta: undefined,
  origin: undefined,
  abortSignal: undefined,
  maxOutputTokens: 1600,
  apiDefaults: { generation: { temperature: 0.1 } },
} as const;

interface ScopedRepairEntry {
  readonly projectKey: string;
  readonly expiresAtMs: number;
  readonly projectId: string;
  readonly chapterId: string;
  readonly episodeId: string;
  readonly allowAdult: boolean;
}
interface ProposalRecord extends ScopedRepairEntry {
  readonly targetAxes?: readonly SC.WorldPatchAxis[];
  readonly snapshot: repairRepo.FocusedRepairChapterSnapshot;
  readonly sliceEdits: readonly repairRepo.FocusedRepairSliceEdit[];
  readonly opByDiffId: ReadonlyMap<string, dryRunMod.FocusedRepairCandidateOp>;
}
interface UndoRecord extends ScopedRepairEntry {
  readonly afterWorldSha256: string;
  readonly primarySliceT: number;
  readonly affectedSubjectIds: readonly string[];
  readonly touchedSlicesSnapshot: readonly repairRepo.FocusedRepairTouchedSliceSnapshot[];
}

function createBoundedStore<T extends ScopedRepairEntry>() {
  const entries = new Map<string, T>();
  return {
    set(key: string, entry: T, nowMs: number) {
      for (const [k, v] of entries) if (nowMs > v.expiresAtMs) entries.delete(k);
      entries.delete(key);
      const pks = [...entries].filter(([, v]) => v.projectKey === entry.projectKey);
      while (pks.length >= MAX_PER_PROJECT) entries.delete(pks.shift()![0]);
      while (entries.size >= MAX_GLOBAL) entries.delete(entries.keys().next().value!);
      entries.set(key, entry);
    },
    lookup(projectKey: string, key: string, nowMs: number) {
      const entry = entries.get(key);
      if (!entry || entry.projectKey !== projectKey) return { status: 'missing' as const };
      if (nowMs <= entry.expiresAtMs) return { status: 'hit' as const, entry };
      entries.delete(key);
      return { status: 'expired' as const };
    },
    peek(projectKey: string, key: string) {
      const entry = entries.get(key);
      return entry && entry.projectKey === projectKey ? entry : undefined;
    },
    consume: (key: string) => entries.delete(key),
    evictProject: (pk: string) => {
      for (const [k, v] of entries) if (v.projectKey === pk) entries.delete(k);
    },
    clear: () => entries.clear(),
  };
}

const proposalStore = createBoundedStore<ProposalRecord>();
const undoStore = createBoundedStore<UndoRecord>();
const projectKeyOf = (dir: string) => foldPathForDenyOrKey(path.resolve(dir));

export function resolveFocusedRepairDualTrackTarget(
  kind: 'proposal' | 'undo',
  projectPath: string,
  token: string,
): { targetChapterId: string; targetEpisodeId: string } | undefined {
  if (!projectPath?.trim() || !token?.trim()) return undefined;
  const entry = (kind === 'proposal' ? proposalStore : undoStore).peek(
    projectKeyOf(projectPath),
    token,
  );
  return entry ? { targetChapterId: entry.chapterId, targetEpisodeId: entry.episodeId } : undefined;
}

export function evictFocusedRepairProject(projectDir: string): void {
  if (!projectDir?.trim()) return;
  const key = projectKeyOf(projectDir);
  proposalStore.evictProject(key);
  undoStore.evictProject(key);
}
export const clearFocusedRepairSessionStoreForTest = (): void => {
  proposalStore.clear();
  undoStore.clear();
};
registerProjectDbCloseHook(evictFocusedRepairProject);

export interface FocusedRepairExecutionContext {
  readonly projectPath: string;
  readonly allowAdult: boolean;
}

const DEFAULT_DEPS = {
  getProject,
  resolveEpisodeMetaForChapter,
  readChapterSourceChecked,
  collectAdultProjectEpisodeIds,
  buildProjectChapterTrackMap,
  readModelConfig: readModelConfigFromDisk,
  resolveDefaultModelRef: resolveDefaultNativeModelRef,
  runOneShot: runRoutedNativeOneShot,
  syncUndercurrents: syncUndercurrentSupersessionWithAmendments,
  notifyWorldChanged: sendWorldChanged,
  scheduleNwmRefresh: scheduleBestEffortSdkNwmPostWriteRefresh,
  now: () => Date.now(),
};
export type FocusedRepairEngineDeps = typeof DEFAULT_DEPS;

const fail = <C extends SC.FocusedRepairErrorCode>(code: C, reason: string) => ({
  ok: false as const,
  code,
  reason,
});
const casFail = (code: 'cas_conflict' | 'undo_cas_conflict', reason: string, sha: string) => ({
  ok: false as const,
  code,
  reason,
  currentWorldSha256: sha,
});

function isBlockedTrack(
  deps: FocusedRepairEngineDeps,
  projectPath: string,
  allowAdult: boolean,
  target: { chapterId: string; episodeId?: string; allowAdult?: boolean },
  chapterRead?: ChapterSourceReadOutcome,
): boolean {
  if (allowAdult) return false;
  if (target.allowAdult) return true;
  const meta = deps.buildProjectChapterTrackMap(projectPath).get(target.chapterId);
  if (meta && shouldExcludeChapterFromTrack(meta, 'dual_track_public')) return true;
  if (target.episodeId && deps.collectAdultProjectEpisodeIds(projectPath).has(target.episodeId))
    return true;
  return (
    chapterRead?.kind === 'text' &&
    sanitizer.hasRestrictedFrontmatterDocument(chapterRead.text, STRICT_BOTH)
  );
}

function selectModelRef(deps: FocusedRepairEngineDeps): SC.ModelRef | undefined {
  try {
    const cfg = deps.readModelConfig();
    const s = cfg.taskModels?.extraction ?? cfg.taskModels?.['review-judge'];
    return s?.keyId && s?.modelId
      ? { keyId: s.keyId, modelId: s.modelId }
      : deps.resolveDefaultModelRef(cfg);
  } catch {
    return undefined;
  }
}

function notifyPostWrite(
  deps: FocusedRepairEngineDeps,
  projectPath: string,
  projectId: string,
  sliceT: number,
  subjectIds: readonly string[],
  reason: 'focused_repair_commit' | 'focused_repair_undo',
): void {
  const evt: SC.WorldChangedEvent = {
    projectId,
    kind: 'amendment',
    sliceT,
    ...(subjectIds.length > 0 ? { subjectIds: [...subjectIds] } : {}),
  };
  for (const fn of [
    () => deps.syncUndercurrents(projectId),
    () => deps.notifyWorldChanged(evt),
    () => deps.scheduleNwmRefresh({ projectPath, reason }),
  ]) {
    try {
      fn();
    } catch {}
  }
}

export async function previewFocusedStateRepair(
  input: SC.FocusedRepairPreviewInput,
  ctx: FocusedRepairExecutionContext,
  overrides?: Partial<FocusedRepairEngineDeps>,
): Promise<SC.FocusedRepairPreviewResult> {
  const deps: FocusedRepairEngineDeps = { ...DEFAULT_DEPS, ...overrides };
  const projectPath = path.resolve(ctx.projectPath);
  const project = deps.getProject(projectPath);
  if (!project) return fail('no_world_state_baseline', '未找到已注册的项目');

  const epMeta = await deps.resolveEpisodeMetaForChapter(projectPath, input.chapterId);
  const chapterRead = deps.readChapterSourceChecked(projectPath, input.chapterId);
  // Fail-Closed dual-track gate runs BEFORE existence checks to prevent any existence oracle.
  const target = { chapterId: input.chapterId, episodeId: epMeta.episodeId };
  if (
    isBlockedTrack(deps, projectPath, ctx.allowAdult, target, chapterRead) ||
    (!ctx.allowAdult && sanitizer.hasAdultRestrictedTextContent(input.instruction))
  ) {
    return fail('rating_track_blocked', RATING_BLOCKED);
  }
  if (chapterRead.kind === 'absent') return fail('chapter_not_found', '未找到目标章节正文');
  if (!epMeta.episodeId) return fail('episode_unmapped', '目标章节尚未关联分集大纲');

  const { chapterId, targetAxes } = input;
  const { episodeId } = epMeta;
  const snapshot = repairRepo.readFocusedRepairChapterSnapshot(
    project.projectId,
    episodeId,
    targetAxes,
  );
  if (snapshot.chapterSlices.length === 0)
    return fail('no_world_state_baseline', '当前章节尚无已提取的世界状态基线');
  const modelRef = selectModelRef(deps);
  if (!modelRef) return fail('model_unavailable', '未配置可用文本模型');

  const bounded = dryRunMod.buildBoundedRepairContext({
    snapshot,
    chapterBody: chapterRead.kind === 'text' ? chapterRead.text : '',
    instruction: input.instruction,
    allowAdult: ctx.allowAdult,
    targetAxes,
  });
  const trackRule = ctx.allowAdult
    ? 'Keep patches faithful to canon.'
    : 'General track only: never emit adult/restricted content.';
  const system =
    'Output ONLY strict JSON: {"summary":"...","ops":[{"sliceId":"...","subjectId":"...","axis":"physical|cognitive|emotional|relational|factional","path":"/ptr","op":"replace|increment|remove|append","value":...,"rationale":"..."}]}\n' +
    `Rules: use only provided sliceIds; valid RFC 6902 JSON Pointer starting with "/"; omit no-op edits; stay within allowedAxes; ${trackRule}`;
  const initialUser = JSON.stringify({ instruction: input.instruction, ...bounded }, null, 2);
  const history: SC.PiNativeHistoryMessage[] = [];
  const invocationKey = `focused-repair:${project.projectId}:${episodeId}:${randomUUID()}`;
  const maxAttempts = 1 + FOCUSED_REPAIR_MAX_RETRIES;
  let lastCode: SC.FocusedRepairErrorCode = 'dry_run_rejected';
  let lastReason = '聚焦纠偏试跑失败';
  let lastDiags: readonly string[] = [];

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const diag = lastDiags.join('; ').trim().slice(0, 400);
    const user =
      attempt === 1
        ? initialUser
        : `Validation failed: ${diag}. Return corrected strict JSON with valid effective ops.`;
    let raw: string;
    try {
      raw = (
        await deps.runOneShot({
          ...ONESHOT_BASE,
          projectPath,
          invocationKey,
          attempt,
          modelRef,
          system,
          history: history.length > 0 ? history : undefined,
          user,
        })
      ).content;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ...fail('model_failed', `模型调用失败: ${msg}`), attempts: attempt };
    }

    const parsed = dryRunMod.parseFocusedRepairLlmOutput(raw);
    if (!parsed.ok) {
      [lastCode, lastReason, lastDiags] = [
        'dry_run_rejected',
        '模型输出未能解析为合法 JSON',
        [parsed.error],
      ];
    } else {
      const dr = dryRunMod.runFocusedRepairDryRunInMemory({
        snapshot,
        candidateOps: parsed.data.ops,
        allowAdult: ctx.allowAdult,
        targetAxes,
      });
      if (dr.ok) {
        const nowMs = deps.now();
        const expiresAtMs = nowMs + FOCUSED_REPAIR_PROPOSAL_TTL_MS;
        const proposalId = randomUUID();
        const base = {
          projectKey: projectKeyOf(projectPath),
          projectId: project.projectId,
          chapterId,
          episodeId,
          allowAdult: ctx.allowAdult,
          expiresAtMs,
        };
        proposalStore.set(
          proposalId,
          { ...base, targetAxes, snapshot, sliceEdits: dr.sliceEdits, opByDiffId: dr.opByDiffId },
          nowMs,
        );
        return {
          ok: true,
          proposalId,
          chapterId,
          episodeId,
          baseWorldSha256: snapshot.worldSourceSha256,
          attempts: attempt as 1 | 2,
          summary: parsed.data.summary,
          diffs: dr.diffs,
          expiresAtMs,
        };
      }
      [lastCode, lastReason, lastDiags] = [dr.code, dr.reason, dr.diagnostics];
    }
    if (attempt < maxAttempts) {
      history.push(
        { role: 'user', content: user },
        { role: 'assistant', content: raw.slice(0, 1200) },
      );
    }
  }
  return { ...fail(lastCode, lastReason), attempts: maxAttempts, diagnostics: lastDiags };
}

export async function commitFocusedStateRepair(
  input: SC.FocusedRepairCommitInput,
  ctx: FocusedRepairExecutionContext,
  overrides?: Partial<FocusedRepairEngineDeps>,
): Promise<SC.FocusedRepairCommitResult> {
  const deps: FocusedRepairEngineDeps = { ...DEFAULT_DEPS, ...overrides };
  const projectPath = path.resolve(ctx.projectPath);
  const projectKey = projectKeyOf(projectPath);
  const hit = proposalStore.lookup(projectKey, input.proposalId, deps.now());
  if (hit.status !== 'hit') {
    return hit.status === 'expired'
      ? fail('proposal_expired', '纠偏提案已过期，请重新预览')
      : fail('proposal_not_found', '未找到对应的纠偏提案');
  }
  const p = hit.entry;
  if (isBlockedTrack(deps, projectPath, ctx.allowAdult, p)) {
    return fail('rating_track_blocked', RATING_BLOCKED);
  }
  const lockedBaseSha = p.snapshot.worldSourceSha256;
  if (input.expectedBaseWorldSha256 !== lockedBaseSha) {
    return casFail(
      'cas_conflict',
      '世界状态基线哈希与提案快照不匹配，请重新预览',
      repairRepo.readLiveWorldSourceSha256(p.projectId),
    );
  }

  let sliceEdits = p.sliceEdits;
  if (input.selectedDiffIds?.length) {
    const ops: dryRunMod.FocusedRepairCandidateOp[] = [];
    for (const id of new Set(input.selectedDiffIds)) {
      const op = p.opByDiffId.get(id);
      if (!op) return fail('dry_run_rejected', `无效的补丁选择项: ${id}`);
      ops.push(op);
    }
    const sub = dryRunMod.runFocusedRepairDryRunInMemory({
      snapshot: p.snapshot,
      candidateOps: ops,
      allowAdult: ctx.allowAdult,
      targetAxes: p.targetAxes,
    });
    if (!sub.ok) return fail(sub.code, sub.reason);
    sliceEdits = sub.sliceEdits;
  }

  const tx = repairRepo.commitFocusedRepairAmendmentsTx({
    projectId: p.projectId,
    episodeId: p.episodeId,
    expectedBaseWorldSha256: lockedBaseSha,
    sliceEdits,
  });
  if (!tx.ok) {
    return casFail('cas_conflict', '世界状态已发生并发变更，请重新预览', tx.currentWorldSha256);
  }

  proposalStore.consume(input.proposalId);
  const undoToken = randomUUID();
  const nowMs = deps.now();
  const undoExpiresAtMs = nowMs + FOCUSED_REPAIR_UNDO_TTL_MS;
  const { projectId, chapterId, episodeId, allowAdult } = p;
  const { primarySliceT, affectedSubjectIds, touchedSlicesSnapshot, afterWorldSha256 } = tx;
  const undoRec: UndoRecord = {
    projectKey,
    projectId,
    chapterId,
    episodeId,
    allowAdult,
    afterWorldSha256,
    primarySliceT,
    affectedSubjectIds,
    touchedSlicesSnapshot,
    expiresAtMs: undoExpiresAtMs,
  };
  undoStore.set(undoToken, undoRec, nowMs);
  notifyPostWrite(
    deps,
    projectPath,
    projectId,
    primarySliceT,
    affectedSubjectIds,
    'focused_repair_commit',
  );
  return {
    ok: true,
    undoToken,
    chapterId,
    appliedCount: tx.appliedCount,
    beforeWorldSha256: tx.beforeWorldSha256,
    afterWorldSha256,
    affectedSubjectIds,
    undoExpiresAtMs,
  };
}

export async function undoFocusedStateRepair(
  input: SC.FocusedRepairUndoInput,
  ctx: FocusedRepairExecutionContext,
  overrides?: Partial<FocusedRepairEngineDeps>,
): Promise<SC.FocusedRepairUndoResult> {
  const deps: FocusedRepairEngineDeps = { ...DEFAULT_DEPS, ...overrides };
  const projectPath = path.resolve(ctx.projectPath);
  const hit = undoStore.lookup(projectKeyOf(projectPath), input.undoToken, deps.now());
  if (hit.status !== 'hit') return fail('undo_not_found', '撤销凭证不存在或已过期');
  const r = hit.entry;
  if (isBlockedTrack(deps, projectPath, ctx.allowAdult, r)) {
    return fail('rating_track_blocked', RATING_BLOCKED);
  }
  if (input.expectedAfterWorldSha256 !== r.afterWorldSha256) {
    return casFail(
      'undo_cas_conflict',
      '撤销目标哈希与主进程落盘快照不匹配，已拒绝撤销',
      repairRepo.readLiveWorldSourceSha256(r.projectId),
    );
  }
  const tx = repairRepo.undoFocusedRepairAmendmentsTx({
    projectId: r.projectId,
    expectedAfterWorldSha256: r.afterWorldSha256,
    touchedSlicesSnapshot: r.touchedSlicesSnapshot,
  });
  if (!tx.ok) {
    return casFail(
      'undo_cas_conflict',
      '落盘后世界状态已被再次修改，已拒绝撤销',
      tx.currentWorldSha256,
    );
  }
  undoStore.consume(input.undoToken);
  notifyPostWrite(
    deps,
    projectPath,
    r.projectId,
    r.primarySliceT,
    r.affectedSubjectIds,
    'focused_repair_undo',
  );
  return { ok: true, chapterId: r.chapterId, restoredWorldSha256: tx.restoredWorldSha256 };
}
