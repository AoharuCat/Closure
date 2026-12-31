import path from 'node:path';
import {
  detectConservativeRatingScope,
  parseDeconMaterialRef,
  type DeepInquiryRunSummary,
} from '@closure/shared-contracts';
import { isDbOpen } from '@closure/storage-engine/db';
import { listDeconJobs } from '@closure/storage-engine/db/closure-decon';
import { getMaterialRow } from '../db/materialIndexer';
import { getProject, listProjects } from '@closure/storage-engine/db/projectRepository';
import { collectAdultProjectEpisodeIds } from '../db/worldStateRepository';
import { isDeconPipelineInflight } from '../decon/deconRun';
import { projectWriteKey } from '@closure/storage-engine/fs/projectWriteLock';
import {
  collectDeepInquiryAdultScope,
  isDeepInquiryRunAdultRestricted,
  matchesAdultMaterialRef,
  payloadHasAdultOnlyContent,
} from '../runtime/deepInquiry/inquiryGraphV20';
import { withExistingDeepInquiryStoreReadonly } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { listBlockedGatewayClaimsForProject } from '../runtime/gatewayClaimsService';
import { isNativeChapterChainLiveInProcess } from '../runtime/piDurable/dialogueHost/types/ownerGuards';
import { listInterruptedChapterChainEntriesDetached } from '../runtime/piDurable/interruptedChapterChains';
import { normalizeProjectKey } from '@closure/shell-core/core/pathGuard';
import {
  isShowcaseSandboxTarget,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';

const MAX_CHARS = 2400;
const ACTIVE_INQUIRY = new Set(['running', 'pending', 'awaiting-author', 'paused', 'partial']);
const ACTIVE_DECON = new Set(['pending', 'running', 'paused', 'capped', 'failed']);
const STUB_AGENTS = new Set(['chapter-chain-dogfood', 'chapter-reextract']);

export interface ProjectWorkStateSessionMeta {
  readonly id: string;
  readonly projectPath?: string;
  readonly status?: string;
  readonly sessionRole?: string | null;
  readonly agentName?: string;
  readonly messageCount?: number;
  readonly updatedAt?: number;
}
export interface ProjectWorkStateSummaryDeps {
  readonly listSessions?: (projectPath: string) => readonly ProjectWorkStateSessionMeta[];
  readonly getRunState?: (sessionId: string) =>
    | {
        readonly status?: string;
        readonly chainSnapshot?: {
          readonly runId?: string;
          readonly status?: string;
          readonly currentNodeId?: string | null;
          readonly artifacts?: Record<string, unknown>;
        };
      }
    | undefined;
  readonly hasActiveStream?: (sessionId: string) => boolean;
}
export interface WakeupSessionRuntimeLike {
  getSession(
    id: string,
    projectPath?: string,
  ): (ProjectWorkStateSessionMeta & { messages?: readonly unknown[] }) | undefined;
  listSessions(projectPath?: string): { sessions: readonly ProjectWorkStateSessionMeta[] };
}

const shortSid = (sid: string | undefined): string => (sid?.trim() ?? '').slice(0, 8);
const srcTag = (src: string | undefined, cur: string): string =>
  src?.trim() && src.trim() !== cur.trim() ? ` · 原会话:${shortSid(src)}` : '';
const clip = (raw: string, max: number): string => {
  const s = raw.replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
};
const isPrimary = (s: { sessionRole?: string | null; agentName?: string }): boolean =>
  s.sessionRole !== 'child' && !STUB_AGENTS.has(s.agentName ?? '');

function safeAllowAdult(projectRoot: string, isShowcase: boolean): boolean {
  if (isShowcase) return false;
  try {
    return resolveProjectEffectiveRatingTrack(projectRoot).allowAdult;
  } catch {
    return false;
  }
}
function chapterTag(artifacts: Record<string, unknown> | undefined): string {
  if (!artifacts) return '';
  const num = artifacts.chapterNumber ?? artifacts.chapter_number;
  if (typeof num === 'number' && Number.isFinite(num)) return `第${num}章`;
  const id = artifacts.chapterId ?? artifacts.chapter_id ?? artifacts.episodeId;
  return typeof id === 'string' && id.trim() ? clip(id, 24) : '';
}

function collectInquiryAndReading(
  projectRoot: string,
  curSid: string,
  allowAdult: boolean,
): string[] {
  return withExistingDeepInquiryStoreReadonly(
    projectRoot,
    (store) => {
      const adultScope = allowAdult ? null : collectDeepInquiryAdultScope(projectRoot);
      const runs = store
        .listRuns()
        .filter((r) => !r.archivedAtMs)
        .filter((r) => !adultScope || !isDeepInquiryRunAdultRestricted(store, r, adultScope));
      const activeRes: DeepInquiryRunSummary[] = [];
      const activeBoards: DeepInquiryRunSummary[] = [];
      const errOrInt: DeepInquiryRunSummary[] = [];
      const donePending: Array<{ run: DeepInquiryRunSummary; reason: string }> = [];

      for (const r of runs) {
        if (r.mode === 'research' && ACTIVE_INQUIRY.has(r.status)) activeRes.push(r);
        else if (r.mode === 'card_board' && ACTIVE_INQUIRY.has(r.status)) activeBoards.push(r);
        else if (r.status === 'error' || r.status === 'interrupted') errOrInt.push(r);
        else if (r.status === 'completed') {
          const rs: string[] = [];
          if (r.unreadResults > 0) rs.push(`未读:${r.unreadResults}`);
          const ms = r.branchMetadata?.mergeStatus;
          if (ms === 'ready_clean' || ms === 'ready_conflict') rs.push(`分支:${ms}`);
          if (!r.landingExecutionReport) {
            const cnt = store.getRunReports(r.runId).applyPlanCandidates.length;
            if (cnt > 0) rs.push(`待落地候选:${cnt}`);
          }
          if (rs.length > 0) donePending.push({ run: r, reason: rs.join('/') });
        }
      }

      const fmtRun = (prefix: string, r: DeepInquiryRunSummary, detail: string, max = 26) =>
        `${prefix} ${r.runId}《${clip(r.title, max)}》(${detail}${srcTag(r.sourceSessionId, curSid)})`;
      const parts: string[] = [
        ...donePending.slice(0, 3).map(({ run, reason }) => fmtRun('完成待处理', run, reason)),
        ...errOrInt
          .slice(0, 3)
          .map((r) => fmtRun(r.status === 'error' ? '异常' : '中断', r, r.status)),
        ...activeBoards.slice(0, 2).map((r) => fmtRun('卡片板活跃', r, r.status, 24)),
      ];
      if (activeRes.length > 3) {
        parts.push(
          `另有 ${activeRes.length - 3} 个活跃深度推演未在 Top-3 展开，可调 deep_inquiry_read() 省略 runId 列全量`,
        );
      }

      const readings = store
        .listReadingSessions()
        .filter((s) => s.status === 'interrupted')
        .filter((s) => {
          if (!adultScope) return true;
          if (
            payloadHasAdultOnlyContent(s) ||
            s.docIds.some((d) => matchesAdultMaterialRef(d, adultScope.adultMaterialKeys))
          ) {
            return false;
          }
          const focus = store.getReadingFocusPrompt(s.sessionId);
          return (
            (!focus || !payloadHasAdultOnlyContent(focus)) &&
            !payloadHasAdultOnlyContent(store.listReadingTurns(s.sessionId))
          );
        });

      const out: string[] = [];
      if (parts.length > 0) out.push(`- 深度推演：${parts.join('；')}`);
      if (readings.length > 0) {
        out.push(
          `- 深度共读（中断可续跑）：${readings
            .slice(0, 3)
            .map(
              (s) =>
                `${s.sessionId}《${clip(s.title, 24)}》(${s.turnCount}轮${s.currentAction ? `/${s.currentAction}` : ''})`,
            )
            .join('；')}`,
        );
      }
      return out;
    },
    [],
  );
}

const pickStr = (...vals: unknown[]): string | undefined =>
  vals.find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim();

function isChapterChainAdultRestricted(
  projectRoot: string,
  adultEpIds: ReadonlySet<string>,
  chId?: string,
  epId?: string,
  title?: string,
): boolean {
  if (
    title &&
    (payloadHasAdultOnlyContent(title) || detectConservativeRatingScope({ title }) === 'adult_only')
  )
    return true;
  if (epId && adultEpIds.has(epId)) return true;
  if (!chId && !epId) return false;
  try {
    const dec = resolveProjectEffectiveRatingTrack(projectRoot, {
      ...(chId ? { targetChapterId: chId } : {}),
      ...(epId ? { targetEpisodeId: epId } : {}),
    });
    return dec.allowAdult === true || dec.ratingScope === 'adult_only';
  } catch {
    return true;
  }
}

function collectChapterChains(
  projectRoot: string,
  curSid: string,
  allowAdult: boolean,
  deps: ProjectWorkStateSummaryDeps,
): string[] {
  const parts: string[] = [];
  const liveRuns = new Set<string>();
  const liveSids = new Set<string>();
  const adultEpIds = allowAdult ? new Set<string>() : collectAdultProjectEpisodeIds(projectRoot);
  for (const s of deps.listSessions?.(projectRoot) ?? []) {
    const snap = deps.getRunState?.(s.id);
    const chain = snap?.chainSnapshot;
    const running =
      isNativeChapterChainLiveInProcess(projectRoot, s.id) ||
      (chain !== undefined && (snap?.status === 'running' || chain.status === 'running'));
    if (!running) continue;
    const art = chain?.artifacts;
    const chId = pickStr(art?.chapterId, art?.chapter_id);
    const epId = pickStr(art?.episodeId);
    const artTitle = pickStr(art?.chapterTitle, art?.draftTitle);
    if (!allowAdult && isChapterChainAdultRestricted(projectRoot, adultEpIds, chId, epId, artTitle))
      continue;
    liveSids.add(s.id);
    if (chain?.runId) liveRuns.add(chain.runId);
    const ch = chapterTag(art);
    const nd = chain?.currentNodeId ? `/${chain.currentNodeId}` : '';
    parts.push(
      `运行中 ${chain?.runId ?? shortSid(s.id)}${ch ? `(${ch}${nd})` : nd ? `(${nd.slice(1)})` : ''}${srcTag(s.id, curSid)}`,
    );
  }
  try {
    const entries = listInterruptedChapterChainEntriesDetached({
      projectPath: projectRoot,
      isSessionRunning: (sid) =>
        Boolean(deps.hasActiveStream?.(sid)) || isNativeChapterChainLiveInProcess(projectRoot, sid),
    });
    for (const e of entries.slice(0, 3)) {
      if (liveRuns.has(e.runId) || (e.item.sessionId && liveSids.has(e.item.sessionId))) continue;
      if (
        !allowAdult &&
        isChapterChainAdultRestricted(
          projectRoot,
          adultEpIds,
          e.item.chapterId,
          e.item.episodeId,
          e.item.title,
        )
      )
        continue;
      parts.push(
        `中断可续跑 ${e.runId}《${clip(e.item.title, 28)}》(${e.item.status}${srcTag(e.item.sessionId, curSid)})`,
      );
    }
  } catch {}
  return parts.length > 0 ? [`- 写章链：${parts.slice(0, 4).join('；')}`] : [];
}

function collectDecon(projectRoot: string, allowAdult: boolean): string[] {
  if (!isDbOpen()) return [];
  let projectId: string | null = null;
  try {
    const direct = getProject(projectRoot);
    const key = normalizeProjectKey(projectRoot);
    projectId =
      direct && !direct.deletedAt
        ? direct.projectId
        : (listProjects().find((p) => !p.deletedAt && p.path && normalizeProjectKey(p.path) === key)
            ?.projectId ?? null);
  } catch {
    return [];
  }
  if (!projectId) return [];
  try {
    const parts: string[] = [];
    for (const job of listDeconJobs()) {
      const live = isDeconPipelineInflight(job.jobId);
      if (!live && !ACTIVE_DECON.has(job.status)) continue;
      const parsed = parseDeconMaterialRef(job.materialRef);
      const mat = parsed ? getMaterialRow(parsed.materialId) : null;
      if (!mat || (mat.scope === 'project' && mat.projectId !== projectId)) continue;
      if (
        !allowAdult &&
        detectConservativeRatingScope({
          explicitScope: mat.ratingScope,
          name: mat.name,
          filePath: mat.provenance.sourcePath,
          title: mat.provenance.description ?? undefined,
        }) === 'adult_only'
      )
        continue;
      const lbl =
        live || job.status === 'running'
          ? '运行中'
          : job.status === 'failed'
            ? '失败可续跑'
            : job.status === 'paused' || job.status === 'capped'
              ? '门禁等待/暂停'
              : '排队中';
      parts.push(`${job.jobId}《${clip(mat.name, 24)}》(${lbl})`);
      if (parts.length >= 3) break;
    }
    return parts.length > 0 ? [`- 拆书任务：${parts.join('；')}`] : [];
  } catch {
    return [];
  }
}

function collectBlockedClaims(projectRoot: string): string[] {
  try {
    const claims = listBlockedGatewayClaimsForProject(projectRoot);
    if (claims.length === 0) return [];
    const keys = claims.slice(0, 4).map((c) => `${c.resourceId}(${c.toolId})`);
    const more = claims.length > 4 ? ` 等 ${claims.length} 项` : '';
    return [
      `- 被阻塞工具锁：${keys.join('、')}${more}（请提醒作者可在对话面板解锁卡片中手动释放）`,
    ];
  } catch {
    return [];
  }
}

/** Pure read-only project-wide work state aggregator for `<session_state>` tail note (zero DB creation). */
export async function buildProjectWorkStateSummary(
  projectPath: string,
  currentSessionId: string,
  deps: ProjectWorkStateSummaryDeps = {},
): Promise<string | null> {
  if (!projectPath?.trim()) return null;
  const projectRoot = path.resolve(projectPath);
  const isShowcase = isShowcaseSandboxTarget({ projectDir: projectRoot });
  const allowAdult = safeAllowAdult(projectRoot, isShowcase);
  const lines = [
    ...collectInquiryAndReading(projectRoot, currentSessionId, allowAdult),
    ...collectChapterChains(projectRoot, currentSessionId, allowAdult, deps),
    ...(isShowcase ? [] : collectDecon(projectRoot, allowAdult)),
    ...collectBlockedClaims(projectRoot),
  ];
  if (lines.length === 0) return null;
  const full = ['【全项目实时工作态势（跨会话只读）】', ...lines].join('\n');
  return full.length <= MAX_CHARS ? full : `${full.slice(0, MAX_CHARS - 1).trimEnd()}…`;
}

/** Resolve or reload a wakeup target session; falls back only to newest non-empty primary (`messageCount > 0`). */
export async function resolveOrLoadSessionForWakeupWithRuntime(
  rt: WakeupSessionRuntimeLike | undefined,
  targetSessionId: string,
  projectPath: string,
): Promise<string | null> {
  if (!rt || !projectPath?.trim()) return null;
  const projectRoot = path.resolve(projectPath);
  const targetKey = projectWriteKey(projectRoot);
  const sameProj = (p: string | undefined): boolean =>
    Boolean(p?.trim() && projectWriteKey(p) === targetKey);
  const valid = (
    s: (ProjectWorkStateSessionMeta & { messages?: readonly unknown[] }) | undefined,
    requireMsg = false,
  ): boolean =>
    Boolean(
      s &&
        sameProj(s.projectPath) &&
        isPrimary(s) &&
        (!requireMsg || s.messages === undefined || s.messages.length > 0),
    );
  const target = targetSessionId?.trim() ?? '';
  if (target) {
    if (valid(rt.getSession(target))) return target;
    try {
      if (valid(rt.getSession(target, projectRoot))) return target;
    } catch {}
  }
  try {
    const candidates = (rt.listSessions(projectRoot)?.sessions ?? [])
      .filter(
        (s) =>
          s.id &&
          s.id !== target &&
          isPrimary(s) &&
          (s.projectPath === undefined || sameProj(s.projectPath)) &&
          typeof s.messageCount === 'number' &&
          s.messageCount > 0,
      )
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    for (const c of candidates) {
      if (valid(rt.getSession(c.id, projectRoot), true)) return c.id;
    }
  } catch {
    return null;
  }
  return null;
}
