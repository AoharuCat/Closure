import { shell, type IpcMainInvokeEvent } from 'electron';
import { showOpenDialogForEvent } from '../platform/macosDialog';
import { existsSync, mkdirSync, promises as fsPromises } from 'node:fs';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import path from 'node:path';
import {
  PROJECT_HYDRATION_CHANNELS,
  chapterFrontmatterInner,
  countManuscriptWords,
  creativeFieldKeys,
  foldPathForDenyOrKey,
  isMacosSystemJunkName,
  parseChapterFrontmatterOrder,
  sortChapterOrderingEntries,
  type CanonMemoryPolicy,
  type ChapterKind,
  type DistributionMode,
  type ProjectShellSnapshot,
  type ReconcileChaptersMetaResult,
  type RegisteredProject,
} from '@closure/shared-contracts';
import { decodeFileToUtf8 } from '../fs/decodeText';
import {
  hasActiveDeepWork,
  onProjectDeepWorkDrained,
} from '../runtime/deepInquiry/multiOpenConcurrency';
import {
  allowPath,
  assertSafePath,
  assertWritableSafePath,
  getProjectsRoot,
  issueTransientFileGrant,
} from './pathGuard';
import { expandLinuxCaseInsensitiveFilters } from './linuxDialogFilters';
import { registerGuardedIpc } from '../security/guardedIpc';
import {
  assertNotShowcaseSandboxWrite,
  assertSenderBoundToProject,
  clearSenderProjectBootstrapGrants,
  grantSenderProjectBootstrapDir,
  isShowcaseSandboxTarget,
} from './showcaseExecutionPolicy';
import { watchProject, unwatchProject, unwatchProjectForPath } from '../fs/projectWatcher';
import { observeSourceLive } from '../fs/sourceObserver';
import {
  startAssetCardsWatcher,
  stopAssetCardsWatcher,
  stopAssetCardsWatcherForPath,
} from '../db/assetCardsWatcher';
import {
  startSettingMdWatcher,
  stopSettingMdWatcher,
  stopSettingMdWatcherForPath,
} from '../db/settingMdWatcher';
import {
  startChapterChunkWatcher,
  stopChapterChunkWatcher,
  stopChapterChunkWatcherForPath,
} from '../db/chapterChunkWatcher';
import {
  startProjectMaterialWatcher,
  stopProjectMaterialWatcher,
  stopProjectMaterialWatcherForPath,
} from '../db/materialWatcher';
import { closeProjectSqliteDatabase } from '../db/projectDatabase';
import { notifyProjectQuarantined } from './toolNotify';
import { observeOperation } from '../observability/events';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  ensureProject,
  getProject,
  listProjects,
  normalizeProjectRegistryPath,
  touchProject,
} from '../db/projectRepository';
import {
  extractChapterH1Title,
  isPlaceholderChapterTitle,
  readChapterH1TitleFromDisk,
  resolveEffectiveChapterTitle,
} from './chapterTitleSync';
import { registerProjectFileIpc } from './projectFileIpc';
import { pickExistingProjectDirectory, registerProjectParentIpc } from './projectParentIpc';
import {
  projectMetaToLegacyShape,
  registerProjectMetaIpc,
  resolveProjectCoverImage,
} from './projectMetaIpc';
import {
  beginProjectOpenSession,
  cancelAllProjectOpenSessions,
  cancelProjectOpenSession,
  ensureProjectWatchSession,
  getCurrentProjectOpenEpoch,
  markProjectChaptersReconciled,
} from './projectOpenCoordinator';
import { registerWritingRulesAndBatchIpc } from './toolHandlers/writingRulesAndBatchHandlers';
import {
  deleteProject,
  duplicateProject,
  registerProjectLifecycleTeardownHook,
  renameProject,
  type ProjectLifecycleTeardownMode,
} from './projectLifecycle';
import { withProjectLock, projectWriteKey } from '../fs/projectWriteLock';
import { loadVerifiedProjectDocument } from './projectIdentity';
// C4.2 W1（自动备份）：项目打开锚定里程碑基线 + 项目关闭/切换兜底即时 flush（放弃防抖窗）。
import {
  flushAllPendingForClose,
  hasBackupSchedulerPendingWork,
  noteProjectOpened,
} from './backupScheduler';
// 09-21-subagent-bg-decouple W3（design §2 / prd R6）：项目关闭/删除级联杀——该项目名下全部
// running 后台子 agent abort（能力面单源在 agent 包 BgTaskRegistry，shell 只挂接生命周期钩子）。
import {
  cancelBgTasksForProject,
  closeProjectSessionDb,
  getBgTaskRegistry,
} from '@closure/desktop-agent';
// MR-3 D2：项目关闭/切换收口 per-project pi-durable dialogue host（best-effort；租约 TTL 兜底）。
import { closeDialogueHostsForProject } from '../runtime/piDurable/dialogueHostRegistry';
import { closeDeepInquiryStoreForProject } from '../runtime/deepInquiry/sqliteStore';
import { getLogger } from '../logger';
import {
  admitRegisteredProjectIdentity,
  assertProjectWorkspacePathAdmission,
} from '../bootstrap/identityMigrationStartup';

const logger = getLogger();

/**
 * W3：项目关闭/切换级联的项目路径记忆。`project:watch`（项目打开）时登记、`project:unwatch`
 * （项目关闭/切换）时消费并清空——unwatch 通道零参数（关的是「当前活跃项目」），路径在
 * watch 侧已知。app 退出不经此路径（进程死 → 重启对账标 interrupted，design D6）。
 * CR-8 改 Set：project:watch 连续两次（切换未先 unwatch / 重复 watch）不再覆写丢前项目锚
 * ——unwatch 消费全部并清，级联取消面不因覆写漏项目。
 */
const watchedProjectDirs = new Set<string>();
/** Migration never substitutes best-effort unwatch for strict quiescence. */
export function assertIdentityMigrationProjectUnwatched(projectPath: string): void {
  for (const watched of watchedProjectDirs) {
    if (projectWriteKey(watched) === projectWriteKey(projectPath))
      throw new Error('identity-migration-project-still-watched');
  }
}

/**
 * MR-3 D5 admission-intake G1（root）：watch 登记的**注册 sender** 面——
 * `project:watch` 的 Electron sender 身份（`event.sender.id`，宿主指派的 WebContents
 * id，renderer 不可自报/伪造）→ 其登记的项目目录。消费方（renderer one-shot /
 * storySync 的 trusted host context）据此绑定「请求方 sender ↔ 项目」——全局唯一
 * watched project 不再作为关联证明（另一个窗口/未开项目的 renderer 不能蹭它）。
 * Live eligibility follows watchedProjectDirs; registration identity survives unwatch.
 * sender 销毁（窗口关闭
 * 未 unwatch）即弃自己的登记。同一 sender 连续 watch（切换未先 unwatch）后者覆盖
 * 前者——sender 级与 CR-8 Set 语义一致。
 */
/** Main-only live watch identity. A repeated watch always creates a new object. */
export interface SenderWatchedProjectAssociation {
  readonly projectDir: string;
  readonly sender: IpcMainInvokeEvent['sender'];
}
interface SenderWatchedProjectRegistration {
  readonly identity: SenderWatchedProjectAssociation;
  liveAssociation: SenderWatchedProjectAssociation | undefined;
}
const watchedProjectSenders = new Map<number, SenderWatchedProjectRegistration>();
/** CR-wave-b-9: attach at most one `destroyed` cleanup listener per live `(webContents.id, sender)` instance. */
const watchedSenderDestroyBound = new Map<number, IpcMainInvokeEvent['sender']>();

function registerWatchedProjectSender(
  sender: IpcMainInvokeEvent['sender'],
  senderId: number,
  projectDir: string,
): SenderWatchedProjectRegistration {
  clearSenderProjectBootstrapGrants(senderId);
  const association = Object.freeze({ projectDir, sender });
  const registration: SenderWatchedProjectRegistration = {
    identity: association,
    liveAssociation: association,
  };
  watchedProjectSenders.set(senderId, registration);
  if (typeof sender.once === 'function' && watchedSenderDestroyBound.get(senderId) !== sender) {
    watchedSenderDestroyBound.set(senderId, sender);
    sender.once('destroyed', () => {
      clearSenderProjectBootstrapGrants(senderId);
      if (watchedSenderDestroyBound.get(senderId) === sender)
        watchedSenderDestroyBound.delete(senderId);
      if (watchedProjectSenders.get(senderId)?.identity.sender === sender)
        watchedProjectSenders.delete(senderId);
    });
  }
  return registration;
}

/** Return the same live object so callers can detect replacement, including A → B → A. */
export function getSenderWatchedProjectAssociation(
  senderId: number,
): SenderWatchedProjectAssociation | undefined {
  const association = watchedProjectSenders.get(senderId)?.liveAssociation;
  return association !== undefined && watchedProjectDirs.has(association.projectDir)
    ? association
    : undefined;
}

/** Opaque registration identity, including inactive registrations. Not live authority. */
export function getSenderWatchedProjectRegistrationIdentity(senderId: number): object | undefined {
  return watchedProjectSenders.get(senderId)?.identity;
}

/**
 * MR-3 D5 admission-intake G1：该 sender 是否持有**在世** watch 登记——返回其登记的
 * 项目目录，且该目录必须仍在 watchedProjectDirs 内（一致窗：登记后目录被消费即失效）。
 * 未登记/已失效 ⇒ undefined = 无 trusted sender/project 关联（native 门下的消费方
 * typed 拒绝，不静默落 paid legacy）。
 */
export function getSenderWatchedProjectDir(senderId: number): string | undefined {
  return getSenderWatchedProjectAssociation(senderId)?.projectDir;
}

/** C4.2 CR-7：关闭兜底 flush 的等待预算（mirror AUTO_BACKUP_QUIT_FLUSH_BUDGET_MS 量级）——
 * flush IO 停滞不楔死项目切换，到点放弃（丢失备份由下个触发窗补拍）。 */
const PROJECT_CLOSE_FLUSH_BUDGET_MS = 2_000;

type ProjectLeaderRunChecker = (projectPath: string) => boolean;
let unwatchProjectRunChecker: ProjectLeaderRunChecker | null = null;
const deferredUnwatchHostCloses = new Set<string>();
const pendingUnwatchHostCloses = new Map<string, Promise<void>>();
const projectWatchGenerations = new Map<string, number>();
let projectUnwatchEpoch = 0;

async function awaitBoundedNoThrow(
  work: Promise<unknown>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const safeWork = Promise.resolve(work).catch((err) => {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, `${label} failed`);
  });
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    await Promise.race([safeWork, timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/** 装配缝：注入该项目是否有在途 leader run 的判定（生产 = agentIpc.isProjectLeaderRunActive）。 */
export function setUnwatchProjectRunChecker(fn: ProjectLeaderRunChecker | null | undefined): void {
  unwatchProjectRunChecker = fn ?? null;
}

function isProjectCurrentlyWatched(projectPath: string): boolean {
  const key = projectWriteKey(projectPath);
  for (const watched of watchedProjectDirs) {
    if (projectWriteKey(watched) === key) return true;
  }
  return false;
}

async function drainDeepInquiryForProject(projectPath: string, label: string): Promise<void> {
  try {
    const [{ stopAndDrainAllInquiryRunsForProject }, { stopAndDrainAllReadingSessionsForProject }] =
      await Promise.all([
        import('../runtime/deepInquiry/inquiryGraphV20'),
        import('../runtime/deepInquiry/readingEngine'),
      ]);
    await awaitBoundedNoThrow(
      Promise.allSettled([
        stopAndDrainAllInquiryRunsForProject(projectPath, PROJECT_CLOSE_FLUSH_BUDGET_MS),
        stopAndDrainAllReadingSessionsForProject(projectPath, PROJECT_CLOSE_FLUSH_BUDGET_MS),
      ]),
      PROJECT_CLOSE_FLUSH_BUDGET_MS,
      `${label}: drainDeepInquiryForProject`,
    );
  } catch (err) {
    logger.warn(
      { projectPath, err: err instanceof Error ? err.message : String(err) },
      `${label}: drainDeepInquiryForProject failed`,
    );
  }
}

function triggerUnwatchHostClose(projectPath: string): Promise<void> {
  const key = projectWriteKey(projectPath);
  const dbClosed = (async () => {
    try {
      const { cancelAndDrainProject } = await import('../db/derivedIndexBus');
      await awaitBoundedNoThrow(
        cancelAndDrainProject(projectPath),
        PROJECT_CLOSE_FLUSH_BUDGET_MS,
        'triggerUnwatchHostClose: cancelAndDrainProject',
      );
    } catch (err) {
      logger.warn(
        { projectPath, err: err instanceof Error ? err.message : String(err) },
        'triggerUnwatchHostClose: cancelAndDrainProject failed',
      );
    }
    await drainDeepInquiryForProject(projectPath, 'triggerUnwatchHostClose');
    try {
      closeProjectSqliteDatabase(projectPath);
    } catch (err) {
      logger.warn(
        { projectPath, err: err instanceof Error ? err.message : String(err) },
        'triggerUnwatchHostClose: closeProjectSqliteDatabase failed',
      );
    }
    try {
      closeDeepInquiryStoreForProject(projectPath);
    } catch (err) {
      logger.warn(
        { projectPath, err: err instanceof Error ? err.message : String(err) },
        'triggerUnwatchHostClose: closeDeepInquiryStoreForProject failed',
      );
    }
    try {
      closeProjectSessionDb(projectPath);
    } catch (err) {
      logger.warn(
        { projectPath, err: err instanceof Error ? err.message : String(err) },
        'triggerUnwatchHostClose: closeProjectSessionDb failed',
      );
    }
  })();
  let hostClosePromise: Promise<unknown> = Promise.resolve();
  try {
    const closePromise = closeDialogueHostsForProject(projectPath);
    if (closePromise && typeof closePromise.then === 'function') {
      hostClosePromise = Promise.resolve(closePromise).catch((err) => {
        logger.warn(
          { projectPath, err: err instanceof Error ? err.message : String(err) },
          'triggerUnwatchHostClose: closeDialogueHostsForProject rejected',
        );
      });
    }
  } catch (err) {
    logger.warn(
      { projectPath, err: err instanceof Error ? err.message : String(err) },
      'triggerUnwatchHostClose: closeDialogueHostsForProject threw',
    );
  }
  const tracked = Promise.all([dbClosed, hostClosePromise])
    .then(() => undefined)
    .finally(() => {
      if (pendingUnwatchHostCloses.get(key) === tracked) pendingUnwatchHostCloses.delete(key);
    });
  pendingUnwatchHostCloses.set(key, tracked);
  return dbClosed;
}

/** Re-checks deferred unwatch host/SQLite teardown once active leader/deep work finishes. */
export function consumeDeferredUnwatchHostClose(projectPath: string): void {
  const key = projectWriteKey(projectPath);
  if (!deferredUnwatchHostCloses.delete(key)) return;
  if (unwatchProjectRunChecker?.(projectPath) === true || hasActiveDeepWork(projectPath)) {
    deferredUnwatchHostCloses.add(key);
    return;
  }
  if (isProjectCurrentlyWatched(projectPath)) return;
  void triggerUnwatchHostClose(projectPath);
}
onProjectDeepWorkDrained((projectPath) => consumeDeferredUnwatchHostClose(projectPath));

/** CR-13：有界等待项目后台任务全部终态（cancel 只发 abort 信号，终态经 outcome 链异步回写）。
 * 轮询注册表直到无 running 或超时——超时继续删（abort 已发出，剩余写入窗口可接受；删除主链路
 * 不被悬挂 runLoop 无限阻塞）。 */
async function waitForBgTasksSettled(projectPath: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const running = getBgTaskRegistry()
      .listByProject(projectPath)
      .filter((r) => r.status === 'running');
    if (running.length === 0) return;
    if (Date.now() >= deadline) {
      logger.warn(
        { projectPath, stillRunning: running.length },
        'project:delete: bg tasks not settled within bounded wait → proceeding with deletion (abort signal already sent)',
      );
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function normalizeLexicalProjectKey(targetPath: string): string {
  return foldPathForDenyOrKey(path.resolve(targetPath));
}

function isSameOrInsideWatchedPath(candidate: string, targetRoot: string): boolean {
  for (const [cand, root] of [
    [projectWriteKey(candidate), projectWriteKey(targetRoot)],
    [normalizeLexicalProjectKey(candidate), normalizeLexicalProjectKey(targetRoot)],
  ] as const) {
    if (cand === root) return true;
    const prefix = root.endsWith('/') ? root : `${root}/`;
    if (cand.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Tears down all IPC-tracked watch registrations, 5 directory watchers, pending
 * auto-backup timers, and per-project SQLite handles for `projectPath` before
 * `deleteProject` or `renameProject` touches the filesystem on Windows.
 */
async function teardownWatchedProjectForLifecycle(
  projectPathInput: string,
  mode: ProjectLifecycleTeardownMode,
): Promise<void> {
  const projectPath = path.resolve(projectPathInput);
  const targetKey = projectWriteKey(projectPath);
  cancelProjectOpenSession(projectPath, `lifecycle-${mode}`);
  projectWatchGenerations.set(targetKey, (projectWatchGenerations.get(targetKey) ?? 0) + 1);

  for (const watchedDir of [...watchedProjectDirs]) {
    if (!isSameOrInsideWatchedPath(watchedDir, projectPath)) continue;
    const watchedKey = projectWriteKey(watchedDir);
    if (watchedKey !== targetKey) {
      projectWatchGenerations.set(watchedKey, (projectWatchGenerations.get(watchedKey) ?? 0) + 1);
    }
    watchedProjectDirs.delete(watchedDir);
  }

  for (const registration of watchedProjectSenders.values()) {
    if (
      registration.liveAssociation &&
      isSameOrInsideWatchedPath(registration.liveAssociation.projectDir, projectPath)
    ) {
      registration.liveAssociation = undefined;
    }
  }

  if (mode === 'delete') {
    const cancelled = cancelBgTasksForProject(projectPath);
    if (cancelled > 0) {
      logger.info({ projectPath, cancelled }, 'project:delete cascaded bg task cancellation');
      await waitForBgTasksSettled(projectPath);
    }
  }

  for (const deferredKey of [...deferredUnwatchHostCloses]) {
    if (isSameOrInsideWatchedPath(deferredKey, projectPath)) {
      deferredUnwatchHostCloses.delete(deferredKey);
    }
  }

  const pendingHostCloses: Promise<void>[] = [];
  for (const [pendingKey, pendingPromise] of [...pendingUnwatchHostCloses.entries()]) {
    if (isSameOrInsideWatchedPath(pendingKey, projectPath)) {
      pendingHostCloses.push(pendingPromise);
      pendingUnwatchHostCloses.delete(pendingKey);
    }
  }
  if (pendingHostCloses.length > 0) {
    await awaitBoundedNoThrow(
      Promise.allSettled(pendingHostCloses),
      PROJECT_CLOSE_FLUSH_BUDGET_MS,
      'teardownWatchedProject: pending host closes',
    );
  }

  unwatchProjectForPath(projectPath);
  await awaitBoundedNoThrow(
    Promise.allSettled([
      stopAssetCardsWatcherForPath(projectPath),
      stopSettingMdWatcherForPath(projectPath),
      stopChapterChunkWatcherForPath(projectPath),
      stopProjectMaterialWatcherForPath(projectPath),
    ]),
    PROJECT_CLOSE_FLUSH_BUDGET_MS,
    'teardownWatchedProject: watcher stop',
  );

  if (hasBackupSchedulerPendingWork()) {
    await awaitBoundedNoThrow(
      flushAllPendingForClose(),
      PROJECT_CLOSE_FLUSH_BUDGET_MS,
      'teardownWatchedProject: backup flush',
    );
  }

  await drainDeepInquiryForProject(projectPath, 'teardownWatchedProject');
  closeDeepInquiryStoreForProject(projectPath);
  await awaitBoundedNoThrow(
    closeDialogueHostsForProject(projectPath),
    PROJECT_CLOSE_FLUSH_BUDGET_MS,
    'teardownWatchedProject: closeDialogueHostsForProject',
  );
  closeProjectSessionDb(projectPath);
}

registerProjectLifecycleTeardownHook(teardownWatchedProjectForLifecycle);

/* ── Two-Stage Async Open & Incremental Chapter/WordCount Reconcile (#228) ── */

type DiskChapterMeta = {
  id: string;
  fileName: string;
  title: string;
  /** Real non-placeholder `# H1` heading extracted from the `.md` body (undefined when absent or placeholder). */
  headingTitle?: string;
  contentFile: string;
  explicitOrder: number | null;
  wordCount: number;
  chapterKind?: ChapterKind;
  displayNumber?: string;
  distributionMode?: DistributionMode;
  canonMemoryPolicy?: CanonMemoryPolicy;
  sourceMainlineChapterId?: string;
  candidateTitles?: string[];
  sanitizedFactSummary?: string;
};

type CachedChapterFileEntry = {
  mtimeMs: number;
  size: number;
  diskChapter: DiskChapterMeta;
};

type CachedWordCountEntry = {
  mtimeMs: number;
  size: number;
  count: number;
};

const MAX_CHAPTER_FILE_CACHE_ENTRIES = 4_000;
const MAX_WORD_COUNT_CACHE_ENTRIES = 8_000;

const chapterFileMetaCache = new Map<string, CachedChapterFileEntry>();
const incrementalWordCountCache = new Map<string, CachedWordCountEntry>();

function fileStatCacheKey(fullPath: string): string {
  return foldPathForDenyOrKey(path.resolve(fullPath));
}

function stripYamlQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseOptionalChapterFrontmatter(
  text: string,
): Partial<
  Pick<
    DiskChapterMeta,
    | 'chapterKind'
    | 'displayNumber'
    | 'distributionMode'
    | 'canonMemoryPolicy'
    | 'sourceMainlineChapterId'
    | 'candidateTitles'
    | 'sanitizedFactSummary'
  >
> {
  const fm = chapterFrontmatterInner(text);
  if (!fm) return {};
  const out: Partial<
    Pick<
      DiskChapterMeta,
      | 'chapterKind'
      | 'displayNumber'
      | 'distributionMode'
      | 'canonMemoryPolicy'
      | 'sourceMainlineChapterId'
      | 'candidateTitles'
      | 'sanitizedFactSummary'
    >
  > = {};

  const kindMatch = fm.match(/^(?:chapter_kind|chapterKind)\s*:\s*(.+)$/m);
  if (kindMatch) {
    const val = stripYamlQuotes(kindMatch[1]!);
    if (val === 'interlude') {
      out.chapterKind = 'interlude_bonus';
    } else if (val === 'mainline' || val === 'interlude_bonus' || val === 'side_story') {
      out.chapterKind = val;
    }
  }
  const dispMatch = fm.match(/^(?:display_number|displayNumber)\s*:\s*(.+)$/m);
  if (dispMatch) {
    const val = stripYamlQuotes(dispMatch[1]!);
    if (val) out.displayNumber = val;
  }
  const distMatch = fm.match(/^(?:distribution_mode|distributionMode)\s*:\s*(.+)$/m);
  if (distMatch) {
    const val = stripYamlQuotes(distMatch[1]!);
    if (val === 'public_platform' || val === 'internal_unlocked') {
      out.distributionMode = val;
    }
  }
  const canonMatch = fm.match(/^(?:canon_memory_policy|canonMemoryPolicy)\s*:\s*(.+)$/m);
  if (canonMatch) {
    const val = stripYamlQuotes(canonMatch[1]!);
    if (
      val === 'facts_only_sanitized' ||
      val === 'isolated_if_branch' ||
      val === 'full_canon_merge'
    ) {
      out.canonMemoryPolicy = val;
    }
  }
  const srcMatch = fm.match(/^(?:source_mainline_chapter_id|sourceMainlineChapterId)\s*:\s*(.+)$/m);
  if (srcMatch) {
    const val = stripYamlQuotes(srcMatch[1]!);
    if (val) out.sourceMainlineChapterId = val;
  }
  const sanMatch = fm.match(/^(?:sanitized_fact_summary|sanitizedFactSummary)\s*:\s*(.+)$/m);
  if (sanMatch) {
    const val = stripYamlQuotes(sanMatch[1]!);
    if (val) out.sanitizedFactSummary = val;
  }
  const candMatch = fm.match(/^(?:candidate_titles|candidateTitles)\s*:\s*\[([^\]]*)\]\s*$/m);
  if (candMatch) {
    const items = candMatch[1]!
      .split(',')
      .map((s) => stripYamlQuotes(s))
      .filter(Boolean);
    if (items.length > 0) out.candidateTitles = items;
  }
  return out;
}

function parseDiskChapterMeta(
  fileName: string,
  contentFile: string,
  text: string,
): DiskChapterMeta {
  const id = fileName.replace(/\.md$/i, '');
  const headingTitle = extractChapterH1Title(text);
  const explicitOrder = parseChapterFrontmatterOrder(text);
  const fmMeta = parseOptionalChapterFrontmatter(text);
  const wordCount = countManuscriptWords(text);
  return {
    id,
    fileName,
    title: headingTitle || id,
    ...(headingTitle !== undefined ? { headingTitle } : {}),
    contentFile,
    explicitOrder,
    wordCount,
    ...fmMeta,
  };
}

export function mapStoredChaptersFromDocument(
  doc: Record<string, any> | null | undefined,
  projectDir?: string,
): Array<Record<string, unknown>> {
  const rawChapters = doc?.novel?.chapters;
  if (!Array.isArray(rawChapters)) return [];
  return rawChapters.map((ch: any, idx: number) => {
    const chapterKind = ch.chapter_kind ?? ch.chapterKind;
    const displayNumber = ch.display_number ?? ch.displayNumber;
    const distributionMode = ch.distribution_mode ?? ch.distributionMode;
    const unlockedRatingCeiling = ch.unlocked_rating_ceiling ?? ch.unlockedRatingCeiling;
    const canonMemoryPolicy = ch.canon_memory_policy ?? ch.canonMemoryPolicy;
    const sourceMainlineChapterId = ch.source_mainline_chapter_id ?? ch.sourceMainlineChapterId;
    const candidateTitles = ch.candidate_titles ?? ch.candidateTitles;
    const sanitizedFactSummary = ch.sanitized_fact_summary ?? ch.sanitizedFactSummary;
    const ruleOverrides = ch.rule_overrides ?? ch.ruleOverrides;
    const episodeRefs = ch.episode_refs ?? ch.episodeRefs;
    const sceneSpanBindings = ch.scene_span_bindings ?? ch.sceneSpanBindings;
    const rawSections = Array.isArray(ch.sections) ? ch.sections : [];
    const fallbackContentFile = ch.content_file ?? ch.contentFile;
    const fallbackWordCount = ch.word_count ?? ch.wordCount;
    const sections =
      rawSections.length > 0
        ? rawSections.map((s: any, sIdx: number) => ({
            id: s.id ?? `${ch.id}_sec_${sIdx}`,
            ...(s.title !== undefined ? { title: s.title } : {}),
            sortOrder: s.sort_order ?? s.sortOrder ?? sIdx,
            contentFile: s.content_file ?? s.contentFile ?? `chapters/${ch.id}.md`,
            ...(typeof (s.word_count ?? s.wordCount) === 'number'
              ? { wordCount: s.word_count ?? s.wordCount }
              : {}),
          }))
        : typeof fallbackContentFile === 'string' && fallbackContentFile
          ? [
              {
                id: `${ch.id}_main`,
                sortOrder: 0,
                contentFile: fallbackContentFile,
                ...(typeof fallbackWordCount === 'number' ? { wordCount: fallbackWordCount } : {}),
              },
            ]
          : [];
    const primaryContentFile =
      sections[0] && typeof (sections[0] as { contentFile?: unknown }).contentFile === 'string'
        ? (sections[0] as { contentFile: string }).contentFile
        : `chapters/${String(ch.id)}.md`;
    const diskH1 =
      projectDir && isPlaceholderChapterTitle(ch.title)
        ? readChapterH1TitleFromDisk(projectDir, primaryContentFile)
        : undefined;
    return {
      id: ch.id,
      title: resolveEffectiveChapterTitle(ch.title, diskH1, ch.id),
      sortOrder:
        typeof (ch.sort_order ?? ch.sortOrder) === 'number' ? (ch.sort_order ?? ch.sortOrder) : idx,
      status: ch.status ?? 'draft',
      ...(ch.summary !== undefined ? { summary: ch.summary } : {}),
      ...((ch.summary_source ?? ch.summarySource) !== undefined
        ? { summarySource: ch.summary_source ?? ch.summarySource }
        : {}),
      sections,
      ...(chapterKind !== undefined ? { chapterKind } : {}),
      ...(displayNumber !== undefined ? { displayNumber } : {}),
      ...(distributionMode !== undefined ? { distributionMode } : {}),
      ...(unlockedRatingCeiling !== undefined ? { unlockedRatingCeiling } : {}),
      ...(canonMemoryPolicy !== undefined ? { canonMemoryPolicy } : {}),
      ...(sourceMainlineChapterId !== undefined ? { sourceMainlineChapterId } : {}),
      ...(Array.isArray(candidateTitles) ? { candidateTitles } : {}),
      ...(sanitizedFactSummary !== undefined ? { sanitizedFactSummary } : {}),
      ...(ruleOverrides && typeof ruleOverrides === 'object' ? { ruleOverrides } : {}),
      ...(Array.isArray(episodeRefs) ? { episodeRefs } : {}),
      ...(Array.isArray(sceneSpanBindings) ? { sceneSpanBindings } : {}),
    };
  });
}

function sumStoredWordCount(storedChapters: ReadonlyArray<Record<string, unknown>>): number {
  let sum = 0;
  for (const ch of storedChapters) {
    const sections = Array.isArray(ch.sections)
      ? (ch.sections as Array<{ wordCount?: unknown }>)
      : [];
    for (const sec of sections) {
      if (
        typeof sec.wordCount === 'number' &&
        Number.isFinite(sec.wordCount) &&
        sec.wordCount > 0
      ) {
        sum += sec.wordCount;
      }
    }
  }
  return sum;
}

export function mergeSortedDiskWithStored(
  diskChapters: ReadonlyArray<DiskChapterMeta>,
  storedChapters: ReadonlyArray<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const existingById = new Map(
    storedChapters.map((ch) => [String(ch.id), ch as Record<string, any>]),
  );
  const storedOrderById = new Map<string, number>();
  for (const ch of storedChapters) {
    const ord = (ch as Record<string, unknown>).sortOrder;
    if (typeof ord === 'number' && Number.isInteger(ord) && ord >= 0)
      storedOrderById.set(String(ch.id), ord);
  }
  const orderedDisk =
    storedOrderById.size === 0
      ? diskChapters
      : [...diskChapters]
          .map((d, i) => ({ d, i, o: storedOrderById.get(d.id) }))
          .sort(
            (a, b) =>
              (a.o ?? Number.MAX_SAFE_INTEGER) - (b.o ?? Number.MAX_SAFE_INTEGER) || a.i - b.i,
          )
          .map((x) => x.d);
  let prevSortOrder = -1;
  return orderedDisk.map((disk, index) => {
    const existing = existingById.get(disk.id);
    const existingSections = Array.isArray(existing?.sections)
      ? (existing.sections as Array<Record<string, unknown>>)
      : [];
    let sections: Array<Record<string, unknown>>;
    if (existingSections.length > 0) {
      const targetIdx = existingSections.findIndex(
        (s) => s && typeof s.contentFile === 'string' && s.contentFile === disk.contentFile,
      );
      const updateIdx = targetIdx >= 0 ? targetIdx : 0;
      sections = existingSections.map((sec, sIdx) =>
        sIdx === updateIdx
          ? {
              ...sec,
              id: sec?.id || `${disk.id}_main`,
              ...(sec?.title !== undefined ? { title: sec.title } : {}),
              sortOrder: sec?.sortOrder ?? sIdx,
              contentFile: disk.contentFile,
              wordCount: disk.wordCount,
            }
          : sec,
      );
    } else {
      sections = [
        {
          id: `${disk.id}_main`,
          sortOrder: 0,
          contentFile: disk.contentFile,
          wordCount: disk.wordCount,
        },
      ];
    }
    const chapterKind = existing?.chapterKind ?? disk.chapterKind;
    const displayNumber = existing?.displayNumber ?? disk.displayNumber;
    const distributionMode = existing?.distributionMode ?? disk.distributionMode;
    const unlockedRatingCeiling = existing?.unlockedRatingCeiling;
    const canonMemoryPolicy = existing?.canonMemoryPolicy ?? disk.canonMemoryPolicy;
    const sourceMainlineChapterId =
      existing?.sourceMainlineChapterId ?? disk.sourceMainlineChapterId;
    const candidateTitles = existing?.candidateTitles ?? disk.candidateTitles;
    const sanitizedFactSummary = existing?.sanitizedFactSummary ?? disk.sanitizedFactSummary;
    const ruleOverrides = existing?.ruleOverrides;
    const episodeRefs = existing?.episodeRefs;
    const sceneSpanBindings = existing?.sceneSpanBindings;

    const rawPreferredOrder =
      typeof existing?.sortOrder === 'number' &&
      Number.isInteger(existing.sortOrder) &&
      existing.sortOrder >= 0
        ? existing.sortOrder
        : typeof disk.explicitOrder === 'number' &&
            Number.isInteger(disk.explicitOrder) &&
            disk.explicitOrder >= 0
          ? disk.explicitOrder
          : null;
    const sortOrder =
      rawPreferredOrder !== null && rawPreferredOrder > prevSortOrder
        ? rawPreferredOrder
        : Math.max(index, prevSortOrder + 1);
    prevSortOrder = sortOrder;

    return {
      id: disk.id,
      title: resolveEffectiveChapterTitle(existing?.title, disk.headingTitle, disk.title),
      sortOrder,
      status: existing?.status ?? 'draft',
      ...(existing?.summary !== undefined ? { summary: existing.summary } : {}),
      ...(existing?.summarySource !== undefined ? { summarySource: existing.summarySource } : {}),
      sections,
      ...(chapterKind !== undefined ? { chapterKind } : {}),
      ...(displayNumber !== undefined ? { displayNumber } : {}),
      ...(distributionMode !== undefined ? { distributionMode } : {}),
      ...(unlockedRatingCeiling !== undefined ? { unlockedRatingCeiling } : {}),
      ...(canonMemoryPolicy !== undefined ? { canonMemoryPolicy } : {}),
      ...(sourceMainlineChapterId !== undefined ? { sourceMainlineChapterId } : {}),
      ...(candidateTitles !== undefined ? { candidateTitles } : {}),
      ...(sanitizedFactSummary !== undefined ? { sanitizedFactSummary } : {}),
      ...(ruleOverrides !== undefined ? { ruleOverrides } : {}),
      ...(Array.isArray(episodeRefs) ? { episodeRefs } : {}),
      ...(Array.isArray(sceneSpanBindings) ? { sceneSpanBindings } : {}),
    };
  });
}

function buildCreativeFieldsProjection(doc: Record<string, any>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of creativeFieldKeys) {
    if (key === 'scene_graph') continue;
    const docKey = key === 'outline' ? 'outline_v2' : key;
    const val = doc[docKey];
    if (val !== undefined) {
      fields[key] = val;
    }
  }
  if (doc.outline_v2 !== undefined) {
    fields.outline_v2 = doc.outline_v2;
  }
  return fields;
}

async function collectCountableProseFiles(
  dirPath: string,
  maxDepth: number,
  depth = 0,
): Promise<string[]> {
  if (depth >= maxDepth) return [];
  let entries;
  try {
    entries = await fsPromises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  let count = 0;
  for (const entry of entries) {
    if (count >= 500) break;
    if (
      entry.name.startsWith('.') ||
      entry.name === 'node_modules' ||
      isMacosSystemJunkName(entry.name) ||
      /\.pre-nwm-[^/\\]+$/i.test(entry.name)
    ) {
      continue;
    }
    count += 1;
    if (entry.isDirectory()) {
      if (depth === 0 && entry.name.toLowerCase() === 'inbox') continue;
      const nested = await collectCountableProseFiles(
        path.join(dirPath, entry.name),
        maxDepth,
        depth + 1,
      );
      files.push(...nested);
    } else if (/\.(md|txt)$/i.test(entry.name)) {
      files.push(path.join(dirPath, entry.name));
    }
  }
  return files;
}

async function bindWatchedProjectAndWatchers(
  event: IpcMainInvokeEvent | undefined,
  projectDir: string,
  knownChapterCount?: number,
): Promise<string> {
  const watchKey = projectWriteKey(projectDir);
  const unwatchEpochAtStart = projectUnwatchEpoch;
  const bindGen = (projectWatchGenerations.get(watchKey) ?? 0) + 1;
  projectWatchGenerations.set(watchKey, bindGen);
  deferredUnwatchHostCloses.delete(watchKey);
  const isBindCancelled = (): boolean =>
    projectWatchGenerations.get(watchKey) !== bindGen ||
    projectUnwatchEpoch !== unwatchEpochAtStart ||
    (typeof event?.sender?.isDestroyed === 'function' && event.sender.isDestroyed());

  const pendingClose = pendingUnwatchHostCloses.get(watchKey);
  if (pendingClose) {
    await awaitBoundedNoThrow(
      pendingClose,
      PROJECT_CLOSE_FLUSH_BUDGET_MS,
      'bindWatchedProjectAndWatchers: pending unwatch close',
    );
  }
  if (isBindCancelled()) {
    return '';
  }

  watchProject(projectDir);
  observeOperation('open', 'succeeded');
  watchedProjectDirs.add(projectDir);
  const senderId = event?.sender?.id;
  let registration:
    | {
        identity: SenderWatchedProjectAssociation;
        liveAssociation: SenderWatchedProjectAssociation | undefined;
      }
    | undefined;
  if (
    typeof senderId === 'number' &&
    Number.isSafeInteger(senderId) &&
    event?.senderFrame &&
    event.senderFrame === event.sender.mainFrame &&
    !event.sender.isDestroyed()
  ) {
    registration = registerWatchedProjectSender(event.sender, senderId, projectDir);
  }
  const resolvedId = getProject(path.resolve(projectDir))?.projectId ?? '';
  if (isBindCancelled()) {
    watchedProjectDirs.delete(projectDir);
    if (
      registration &&
      typeof senderId === 'number' &&
      watchedProjectSenders.get(senderId) === registration
    ) {
      watchedProjectSenders.delete(senderId);
    }
    unwatchProjectForPath(projectDir);
    return '';
  }
  if (
    resolvedId !== SHOWCASE_SANDBOX_PROJECT_ID &&
    !isShowcaseSandboxTarget({ projectDir, projectId: resolvedId })
  ) {
    noteProjectOpened(projectDir, knownChapterCount);
    startAssetCardsWatcher(projectDir);
    startSettingMdWatcher(projectDir);
    startChapterChunkWatcher(projectDir);
    startProjectMaterialWatcher(projectDir);
    if (isBindCancelled()) {
      watchedProjectDirs.delete(projectDir);
      if (
        registration &&
        typeof senderId === 'number' &&
        watchedProjectSenders.get(senderId) === registration
      ) {
        watchedProjectSenders.delete(senderId);
      }
      unwatchProjectForPath(projectDir);
      void stopAssetCardsWatcherForPath(projectDir);
      void stopSettingMdWatcherForPath(projectDir);
      void stopChapterChunkWatcherForPath(projectDir);
      void stopProjectMaterialWatcherForPath(projectDir);
      return '';
    }
  }
  return resolvedId;
}

export function registerProjectIpc() {
  const projectsRoot = getProjectsRoot();
  if (!existsSync(projectsRoot)) {
    mkdirSync(projectsRoot, { recursive: true });
  }

  /* ── Dialog-based (user picks path via OS dialog — inherently safe) ── */

  registerGuardedIpc('project:pick-directory', {
    frame: 'main',
    handler: async (event) => {
      const picked = await pickExistingProjectDirectory(event, projectsRoot);
      if (!picked) return null;
      const allowed = normalizeProjectRegistryPath(allowPath(picked));
      grantSenderProjectBootstrapDir(event, allowed);
      return allowed;
    },
  });

  registerGuardedIpc('project:pick-cover-image', {
    frame: 'main',
    handler: async (event) => {
      const result = await showOpenDialogForEvent(event, {
        properties: ['openFile'],
        filters: expandLinuxCaseInsensitiveFilters([
          { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] },
        ]),
      });
      if (result.canceled || !result.filePaths[0]) return null;
      const picked = path.resolve(result.filePaths[0]);
      // 仅签发短期有限次封面读取/拷贝凭证（M-P1-03 / P3-1），绝不永久扩大 readableStaticRoots 或可写根。
      issueTransientFileGrant(picked, {
        senderId: event.sender.id,
        purpose: 'cover-image',
        maxUses: 6,
      });
      return picked;
    },
  });

  /* ── Project-scoped file operations ── */
  // New-project-only parent picker (sender-bound transient grant; never a writable root).
  registerProjectParentIpc();
  registerProjectFileIpc();

  /* ── Meta sync, docx import/conversion, recursive directory read ── */
  registerProjectMetaIpc();

  /* ── Wave 2E: Writing rules, presets, leader persona, batch review & audit rescue ── */
  registerWritingRulesAndBatchIpc();

  /* ── Stage 1 (<200ms) & Stage 2A Two-Stage Async Project Open (#228) ── */
  registerGuardedIpc<[string], ProjectShellSnapshot | null>(PROJECT_HYDRATION_CHANNELS.openShell, {
    frame: 'main',
    handler: async (event, projectDirInput: string): Promise<ProjectShellSnapshot | null> => {
      assertSafePath(projectDirInput);
      const unwatchEpochAtStart = projectUnwatchEpoch;
      const isCancelledOrDestroyed = (): boolean =>
        projectUnwatchEpoch !== unwatchEpochAtStart ||
        (typeof event?.sender?.isDestroyed === 'function' && event.sender.isDestroyed());
      const projectDir = path.resolve(projectDirInput);
      if (!existsSync(projectDir)) return null;
      const hasYaml = existsSync(path.join(projectDir, 'project.yaml'));
      const hasLegacyJson = existsSync(path.join(projectDir, 'project.json'));
      if (!hasYaml && !hasLegacyJson) return null;

      const registration = getProject(projectDir);
      const { loadProject, readProjectDocumentReadOnly, migrateLegacyProjectJsonWithQuarantine } =
        await import('../sync');
      if (isCancelledOrDestroyed()) return null;

      let doc: Record<string, any> | null = null;
      let projectId = '';

      if (registration && !registration.deletedAt) {
        await admitRegisteredProjectIdentity(projectDir);
        if (isCancelledOrDestroyed()) return null;
        projectId = registration.projectId;
        const fastRead = readProjectDocumentReadOnly(projectDir);
        if (!fastRead.ok) {
          // Pure read path: never destructively quarantine/rename corrupt project.yaml on open-shell.
          return null;
        }
        if (
          !registration.identityBackfillPending &&
          !hasLegacyJson &&
          fastRead.document &&
          fastRead.document.meta.project_id === registration.projectId &&
          fastRead.document.narrative_domain !== undefined
        ) {
          doc = fastRead.document as Record<string, any>;
        }
        if (!doc) {
          const verified = await withProjectLock(projectDir, () =>
            loadVerifiedProjectDocument(projectDir, registration),
          );
          if (isCancelledOrDestroyed()) return null;
          if (verified.quarantined) notifyProjectQuarantined(projectDir, verified.quarantined);
          doc = (verified.document as Record<string, any> | null) ?? null;
        }
      } else {
        if (hasLegacyJson) {
          const migrated = await withProjectLock(projectDir, () =>
            migrateLegacyProjectJsonWithQuarantine(projectDir),
          );
          if (isCancelledOrDestroyed()) return null;
          if (migrated.quarantined) notifyProjectQuarantined(projectDir, migrated.quarantined);
          doc = (migrated.document as Record<string, any> | null) ?? null;
        } else {
          // Pure read path: never quarantine/rename project.yaml on open-shell.
          doc = (loadProject(projectDir) as Record<string, any> | null) ?? null;
        }
        if (doc && typeof doc.meta?.project_id === 'string') {
          projectId = doc.meta.project_id;
        }
      }

      if (!doc || isCancelledOrDestroyed()) return null;

      const storedChapters = mapStoredChaptersFromDocument(doc, projectDir);
      const initialWordCount = sumStoredWordCount(storedChapters);
      const meta = projectMetaToLegacyShape(doc.meta ?? {}, projectDir);
      // BUG-W9B-P2-01: Never serve a dangling showcase coverImage path when the file is absent on disk.
      if (
        isShowcaseSandboxTarget({ projectDir, projectId }) &&
        typeof meta.coverImage === 'string' &&
        !existsSync(meta.coverImage)
      ) {
        delete meta.coverImage;
      }
      const creativeFields = buildCreativeFieldsProjection(doc);
      const fieldMetadata = (doc.field_metadata ?? {}) as Record<string, unknown>;

      let sceneGraphSnapshot: Record<string, unknown> | undefined;
      if (projectId && typeof doc.meta?.id === 'string' && doc.meta.id.length > 0) {
        try {
          const liveDoc = observeSourceLive(projectDir, {
            work: { namespace: 'project', workId: doc.meta.id, registryId: projectId },
            domain: 'project-document',
            sourceId: 'project.yaml',
          });
          if (liveDoc.ok) {
            sceneGraphSnapshot = {
              source: liveDoc.observation.ref,
              ...(doc.scene_graph !== undefined ? { graph: doc.scene_graph } : {}),
              ...(doc.episode_outlines !== undefined
                ? { episodeOutlines: doc.episode_outlines }
                : {}),
              ...(doc.promise_registry !== undefined
                ? { promiseRegistry: doc.promise_registry }
                : {}),
            };
          }
        } catch (err) {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err), projectDir },
            'project:open-shell observeSourceLive skipped (continuing without snapshot)',
          );
        }
      }

      if (isCancelledOrDestroyed()) return null;
      const boundId = await bindWatchedProjectAndWatchers(
        event as IpcMainInvokeEvent,
        projectDirInput,
        storedChapters.length,
      );
      if (isCancelledOrDestroyed()) {
        watchedProjectDirs.delete(projectDirInput);
        unwatchProjectForPath(projectDirInput);
        void stopAssetCardsWatcherForPath(projectDirInput);
        void stopSettingMdWatcherForPath(projectDirInput);
        void stopChapterChunkWatcherForPath(projectDirInput);
        void stopProjectMaterialWatcherForPath(projectDirInput);
        return null;
      }
      const effectiveProjectId = projectId || boundId;
      const session = beginProjectOpenSession(projectDirInput, effectiveProjectId);

      return {
        projectId: effectiveProjectId,
        openEpoch: session.epoch,
        meta,
        creativeFields,
        fieldMetadata,
        ...(sceneGraphSnapshot !== undefined ? { sceneGraphSnapshot } : {}),
        storedChapters,
        initialWordCount,
      };
    },
  });

  registerGuardedIpc<[string, number?], ReconcileChaptersMetaResult | null>(
    PROJECT_HYDRATION_CHANNELS.reconcileChaptersMeta,
    {
      frame: 'main',
      handler: async (
        event,
        projectDirInput: string,
        openEpoch?: number,
      ): Promise<ReconcileChaptersMetaResult | null> => {
        assertSenderBoundToProject(event, {
          projectDir: projectDirInput,
          channel: PROJECT_HYDRATION_CHANNELS.reconcileChaptersMeta,
        });
        assertSafePath(projectDirInput);
        const unwatchEpochAtStart = projectUnwatchEpoch;
        const projectDir = path.resolve(projectDirInput);
        if (!existsSync(projectDir)) return null;

        const checkStaleEpoch = (): boolean => {
          if (projectUnwatchEpoch !== unwatchEpochAtStart) return true;
          if (typeof openEpoch !== 'number') return false;
          const activeEpoch = getCurrentProjectOpenEpoch(projectDir);
          return activeEpoch !== undefined && activeEpoch !== openEpoch;
        };
        if (checkStaleEpoch()) return null;

        const { loadProject } = await import('../sync');
        const loadedDoc = loadProject(projectDir);
        const storedChapters = mapStoredChaptersFromDocument(
          loadedDoc as Record<string, any> | null,
        );

        const chaptersDir = path.join(projectDir, 'chapters');
        let mdNames: string[] = [];
        try {
          const entries = await fsPromises.readdir(chaptersDir, { withFileTypes: true });
          mdNames = entries
            .filter((e) => e.isFile() && !isMacosSystemJunkName(e.name) && /\.md$/i.test(e.name))
            .map((e) => e.name);
        } catch {
          mdNames = [];
        }

        const diskChapters: DiskChapterMeta[] = [];
        let yieldedCount = 0;
        for (const fileName of mdNames) {
          if (checkStaleEpoch()) return null;
          yieldedCount += 1;
          if (yieldedCount >= 15) {
            yieldedCount = 0;
            await yieldToEventLoop();
            if (checkStaleEpoch()) return null;
          }
          const fullPath = path.join(chaptersDir, fileName);
          const contentFile = `chapters/${fileName}`;
          const cacheKey = fileStatCacheKey(fullPath);
          try {
            const st = await fsPromises.stat(fullPath);
            const cached = chapterFileMetaCache.get(cacheKey);
            if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
              diskChapters.push(cached.diskChapter);
              incrementalWordCountCache.set(cacheKey, {
                mtimeMs: st.mtimeMs,
                size: st.size,
                count: cached.diskChapter.wordCount,
              });
              continue;
            }
            const text = decodeFileToUtf8(await fsPromises.readFile(fullPath));
            const parsed = parseDiskChapterMeta(fileName, contentFile, text);
            if (chapterFileMetaCache.size >= MAX_CHAPTER_FILE_CACHE_ENTRIES) {
              const oldest = chapterFileMetaCache.keys().next().value;
              if (oldest !== undefined) chapterFileMetaCache.delete(oldest);
            }
            chapterFileMetaCache.set(cacheKey, {
              mtimeMs: st.mtimeMs,
              size: st.size,
              diskChapter: parsed,
            });
            incrementalWordCountCache.set(cacheKey, {
              mtimeMs: st.mtimeMs,
              size: st.size,
              count: parsed.wordCount,
            });
            diskChapters.push(parsed);
          } catch {
            // Skip unreadable/vanished chapter file.
          }
        }

        const chapters =
          diskChapters.length === 0
            ? []
            : mergeSortedDiskWithStored(sortChapterOrderingEntries(diskChapters), storedChapters);
        const changed = JSON.stringify(chapters) !== JSON.stringify(storedChapters);

        // Incremental total project word count across non-/inbox .md/.txt files (reusing chapters cache).
        let totalWordCount = 0;
        const proseFiles = await collectCountableProseFiles(projectDir, 10);
        for (const fullPath of proseFiles) {
          if (checkStaleEpoch()) return null;
          yieldedCount += 1;
          if (yieldedCount >= 15) {
            yieldedCount = 0;
            await yieldToEventLoop();
            if (checkStaleEpoch()) return null;
          }
          const cacheKey = fileStatCacheKey(fullPath);
          try {
            const st = await fsPromises.stat(fullPath);
            const cachedWc = incrementalWordCountCache.get(cacheKey);
            if (cachedWc && cachedWc.mtimeMs === st.mtimeMs && cachedWc.size === st.size) {
              totalWordCount += cachedWc.count;
              continue;
            }
            const text = decodeFileToUtf8(await fsPromises.readFile(fullPath));
            const count = countManuscriptWords(text);
            if (incrementalWordCountCache.size >= MAX_WORD_COUNT_CACHE_ENTRIES) {
              const oldest = incrementalWordCountCache.keys().next().value;
              if (oldest !== undefined) incrementalWordCountCache.delete(oldest);
            }
            incrementalWordCountCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, count });
            totalWordCount += count;
          } catch {
            // Skip unreadable file.
          }
        }

        const effectiveEpoch = openEpoch ?? getCurrentProjectOpenEpoch(projectDir) ?? 0;
        if (effectiveEpoch > 0) {
          markProjectChaptersReconciled(projectDir, effectiveEpoch, chapters.length);
        }

        return {
          openEpoch: effectiveEpoch,
          chapters,
          totalWordCount,
          changed,
        };
      },
    },
  );

  /* ── Local project registration (SQLite) ── */
  registerGuardedIpc<
    [
      {
        projectId?: string;
        name: string;
        type: 'novel' | 'script';
        localFingerprint: string;
        path?: string;
        coverImage?: string;
      },
    ]
  >('project:ensure-registration', {
    frame: 'main',
    extractSandboxTarget: (input) => ({
      projectId: input?.projectId,
      projectPath: input?.path ?? input?.localFingerprint,
    }),
    handler: async (event, input) => {
      const localFingerprint = normalizeProjectRegistryPath(path.resolve(input.localFingerprint));
      const projectPath = normalizeProjectRegistryPath(
        path.resolve(input.path ?? input.localFingerprint),
      );
      if (localFingerprint !== projectPath)
        throw new Error('Project fingerprint must match project path');
      assertNotShowcaseSandboxWrite({ projectId: input.projectId, projectPath, event });
      assertWritableSafePath(projectPath);
      assertProjectWorkspacePathAdmission(projectPath);
      let projectId = input.projectId;
      const { loadProject, readProjectDocumentReadOnly } = await import('../sync');
      const existing = getProject(projectPath);
      if (existing && !existing.deletedAt) {
        await admitRegisteredProjectIdentity(projectPath);
        const ro = readProjectDocumentReadOnly(projectPath);
        if (!ro.ok) {
          return { projectId: existing.projectId, name: existing.name, type: existing.type };
        }
        const verified = await withProjectLock(projectPath, () =>
          loadVerifiedProjectDocument(projectPath, existing),
        );
        if (verified.quarantined) notifyProjectQuarantined(projectPath, verified.quarantined);
        if (verified.document) projectId = existing.projectId;
      }
      if (projectId) {
        const document = loadProject(projectPath);
        if (document?.meta.project_id !== projectId) projectId = undefined;
      }
      const record = ensureProject({ ...input, projectId, localFingerprint, path: projectPath });
      return { projectId: record.projectId, name: record.name, type: record.type };
    },
  });

  // Durable project list for ProjectsPage (survives app version changes / reinstalls).
  registerGuardedIpc('project:list-registered', {
    frame: 'main',
    handler: async () => {
      const { readProjectDocumentReadOnly } = await import('../sync');
      const projects: RegisteredProject[] = [];
      // BUG-W9B-P2-03: Deduplicate Windows drive-letter casing (`c:\...` vs `C:\...`)
      // and return canonical registry paths so Welcome/ProjectsPage never shows duplicates.
      const seenPathKeys = new Set<string>();
      for (const r of listProjects()) {
        const projectPath = normalizeProjectRegistryPath(
          path.resolve(r.path ?? r.localFingerprint),
        );
        const dedupKey = /^[A-Za-z]:\\/.test(projectPath) ? projectPath.toLowerCase() : projectPath;
        if (seenPathKeys.has(dedupKey)) continue;
        try {
          let doc: Record<string, any> | null = null;
          const fastRead = readProjectDocumentReadOnly(projectPath);
          // Pure read-only scan: NEVER rename/quarantine corrupt project.yaml during listing.
          if (!fastRead.ok) continue;
          if (
            fastRead.document &&
            !r.identityBackfillPending &&
            !existsSync(path.join(projectPath, 'project.json')) &&
            fastRead.document.meta.project_id === r.projectId &&
            fastRead.document.narrative_domain !== undefined
          ) {
            doc = fastRead.document as Record<string, any>;
          } else if (fastRead.document) {
            const diskId =
              typeof fastRead.document.meta.project_id === 'string'
                ? fastRead.document.meta.project_id.trim()
                : '';
            if (diskId && diskId !== r.projectId) continue;
            doc = fastRead.document as Record<string, any>;
          } else if (existsSync(path.join(projectPath, 'project.json'))) {
            const verified = await withProjectLock(projectPath, () =>
              loadVerifiedProjectDocument(projectPath, r),
            );
            if (verified.quarantined) notifyProjectQuarantined(projectPath, verified.quarantined);
            doc = (verified.document as Record<string, any> | null) ?? null;
          }
          if (!doc) continue;
          const meta = doc.meta ?? {};
          const chapterCount = Array.isArray(doc.novel?.chapters) ? doc.novel.chapters.length : 0;
          const resolvedCover = resolveProjectCoverImage(
            r.coverImage ?? meta.cover_image,
            projectPath,
          );
          const existingCover =
            resolvedCover && existsSync(resolvedCover) ? resolvedCover : undefined;
          seenPathKeys.add(dedupKey);
          projects.push({
            projectId: r.projectId,
            name: r.name,
            type: r.type,
            path: normalizeProjectRegistryPath(allowPath(projectPath)),
            coverImage: existingCover,
            ...(typeof meta.logline === 'string' && meta.logline ? { logline: meta.logline } : {}),
            ...(typeof meta.synopsis === 'string' && meta.synopsis
              ? { synopsis: meta.synopsis }
              : {}),
            ...(typeof meta.genre === 'string' && meta.genre ? { genre: meta.genre } : {}),
            chapterCount,
            lastOpenedAt: r.lastOpenedAt,
            createdAt: r.createdAt,
            updatedAt:
              typeof meta.updated_at === 'string' && meta.updated_at
                ? meta.updated_at
                : r.updatedAt,
          });
        } catch {
          continue;
        }
      }
      return projects;
    },
  });

  registerGuardedIpc<[{ localFingerprint: string; coverImage?: string }]>(
    'project:touch-registration',
    {
      frame: 'main',
      extractSandboxTarget: (input) => ({ projectPath: input?.localFingerprint }),
      handler: async (event, input) => {
        assertNotShowcaseSandboxWrite({ projectPath: input?.localFingerprint, event });
        touchProject(input);
      },
    },
  );

  registerGuardedIpc<[string, string]>('project:duplicate', {
    frame: 'main',
    extractSandboxTarget: (projectPath) => ({ projectPath }),
    handler: async (event, projectPath, name) => {
      assertNotShowcaseSandboxWrite({ projectPath, event });
      assertWritableSafePath(projectPath);
      return duplicateProject(projectPath, name);
    },
  });

  registerGuardedIpc<[string, string]>('project:rename', {
    frame: 'main',
    extractSandboxTarget: (projectPath) => ({ projectPath }),
    handler: async (event, projectPath, name) => {
      assertNotShowcaseSandboxWrite({ projectPath, event });
      assertWritableSafePath(projectPath);
      await teardownWatchedProjectForLifecycle(projectPath, 'rename');
      return renameProject(projectPath, name);
    },
  });

  registerGuardedIpc<[string]>('project:delete', {
    frame: 'main',
    extractSandboxTarget: (projectPath) => ({ projectPath }),
    handler: async (event, projectPath) => {
      assertNotShowcaseSandboxWrite({ projectPath, event });
      assertWritableSafePath(projectPath);
      // W3 级联：删项目先杀其后台子 agent（防 bg 子 run 向将删目录续写）——取消数记日志不阻塞删除。
      const cancelled = cancelBgTasksForProject(projectPath);
      if (cancelled > 0) {
        logger.info({ projectPath, cancelled }, 'project:delete cascaded bg task cancellation');
        // CR-13：cancel 是异步 abort 信号，立即 trash 会与仍在收尾写盘的子 runLoop 竞态（部分
        // 落盘写进将删目录/写一半被回收）。有界 await 终态收敛（waitForBgTasksSettled）再删。
        await waitForBgTasksSettled(projectPath);
      }
      await teardownWatchedProjectForLifecycle(projectPath, 'delete');
      return deleteProject(projectPath, (target) => shell.trashItem(target));
    },
  });

  /* ── Filesystem watcher (auto-refresh on external changes) ── */
  registerGuardedIpc<[string]>('project:watch', {
    frame: 'main',
    handler: async (event, projectDir) => {
      if (typeof projectDir !== 'string' || !projectDir.trim() || !path.isAbsolute(projectDir)) {
        throw new Error('Invalid project directory for project:watch');
      }
      assertSafePath(projectDir);
      const senderIdAtStart = (event as IpcMainInvokeEvent | undefined)?.sender?.id;
      if (typeof senderIdAtStart === 'number' && Number.isSafeInteger(senderIdAtStart)) {
        const prev = watchedProjectSenders.get(senderIdAtStart);
        if (prev) {
          prev.liveAssociation = undefined;
          watchedProjectSenders.delete(senderIdAtStart);
        }
      }
      const watchKey = projectWriteKey(projectDir);
      const unwatchEpochAtStart = projectUnwatchEpoch;
      const watchGen = (projectWatchGenerations.get(watchKey) ?? 0) + 1;
      projectWatchGenerations.set(watchKey, watchGen);
      deferredUnwatchHostCloses.delete(watchKey);
      const isWatchCancelled = (): boolean =>
        projectWatchGenerations.get(watchKey) !== watchGen ||
        projectUnwatchEpoch !== unwatchEpochAtStart ||
        (typeof (event as IpcMainInvokeEvent | undefined)?.sender?.isDestroyed === 'function' &&
          (event as IpcMainInvokeEvent).sender.isDestroyed());
      const pendingClose = pendingUnwatchHostCloses.get(watchKey);
      if (pendingClose) {
        await awaitBoundedNoThrow(
          pendingClose,
          PROJECT_CLOSE_FLUSH_BUDGET_MS,
          'project:watch pending unwatch close',
        );
      }
      if (isWatchCancelled()) return;
      await admitRegisteredProjectIdentity(projectDir);
      if (isWatchCancelled()) return;
      watchProject(projectDir);
      observeOperation('open', 'succeeded');
      watchedProjectDirs.add(projectDir);
      const senderId = (event as IpcMainInvokeEvent | undefined)?.sender?.id;
      if (
        typeof senderId === 'number' &&
        Number.isSafeInteger(senderId) &&
        event.senderFrame &&
        event.senderFrame === event.sender.mainFrame &&
        !event.sender.isDestroyed()
      ) {
        registerWatchedProjectSender(event.sender, senderId, projectDir);
      }
      const chapterProjectId = getProject(path.resolve(projectDir))?.projectId ?? '';
      const isShowcase =
        chapterProjectId === SHOWCASE_SANDBOX_PROJECT_ID ||
        isShowcaseSandboxTarget({ projectDir, projectId: chapterProjectId });
      await import('./tavernCompatIpc')
        .then((m) =>
          m.notifyTavernActiveProjectChanged(
            isShowcase ? null : projectDir,
            chapterProjectId || undefined,
          ),
        )
        .catch((err) => {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'project:watch tavern-compat teardown failed',
          );
        });
      if (isShowcase) return;
      // C4.2 W1：备份调度器会话重置 + 里程碑基线锚定（当前章数；本会话新增章越过 %10
      // 边界才打 tag——已存在的章不产里程碑，防重启后重复打 tag）。
      noteProjectOpened(projectDir);
      startAssetCardsWatcher(projectDir);
      startSettingMdWatcher(projectDir);
      startChapterChunkWatcher(projectDir);
      startProjectMaterialWatcher(projectDir);
      ensureProjectWatchSession(projectDir, chapterProjectId);
    },
  });

  registerGuardedIpc('project:unwatch', {
    frame: 'main',
    handler: async () => {
      projectUnwatchEpoch += 1;
      try {
        cancelAllProjectOpenSessions('project-unwatch');
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'project:unwatch cancelAllProjectOpenSessions failed',
        );
      }
      // 先停目录 watcher 并清理活跃 sender 关联，再排空 DerivedIndexBus 并关闭 SQLite（与 projectLifecycle.ts:169-205 对齐）。
      const dirsToUnwatch = [...watchedProjectDirs];
      watchedProjectDirs.clear();
      for (const registration of watchedProjectSenders.values())
        registration.liveAssociation = undefined;
      try {
        unwatchProject();
      } catch (err) {
        logger.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'project:unwatch unwatchProject failed',
        );
      }
      try {
        stopAssetCardsWatcher();
      } catch {
        /* ignore */
      }
      try {
        stopSettingMdWatcher();
      } catch {
        /* ignore */
      }
      try {
        stopChapterChunkWatcher();
      } catch {
        /* ignore */
      }
      try {
        stopProjectMaterialWatcher();
      } catch {
        /* ignore */
      }
      await import('./tavernCompatIpc')
        .then((m) => m.notifyTavernActiveProjectChanged(null))
        .catch((err) => {
          logger.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'project:unwatch tavern-compat teardown failed',
          );
        });
      // Unwatch cascades cancellation for running background subagents on unwatched project dirs.
      for (const watchedDir of dirsToUnwatch) {
        let cancelled = 0;
        try {
          cancelled = cancelBgTasksForProject(watchedDir);
        } catch (err) {
          logger.warn(
            { projectPath: watchedDir, err: err instanceof Error ? err.message : String(err) },
            'project:unwatch cancelBgTasksForProject failed',
          );
        }
        if (cancelled > 0)
          logger.info(
            { projectPath: watchedDir, cancelled },
            'project:unwatch cascaded bg task cancellation',
          );
        const key = projectWriteKey(watchedDir);
        if (unwatchProjectRunChecker?.(watchedDir) === true || hasActiveDeepWork(watchedDir)) {
          deferredUnwatchHostCloses.add(key);
        } else if (cancelled > 0) {
          const genAtUnwatch = projectWatchGenerations.get(key) ?? 0;
          const settledClose = waitForBgTasksSettled(watchedDir)
            .then(() => {
              if (pendingUnwatchHostCloses.get(key) === settledClose)
                pendingUnwatchHostCloses.delete(key);
              if (
                (projectWatchGenerations.get(key) ?? 0) !== genAtUnwatch ||
                isProjectCurrentlyWatched(watchedDir)
              )
                return;
              if (
                unwatchProjectRunChecker?.(watchedDir) === true ||
                hasActiveDeepWork(watchedDir)
              ) {
                deferredUnwatchHostCloses.add(key);
                return;
              }
              return triggerUnwatchHostClose(watchedDir);
            })
            .catch((err) => {
              if (pendingUnwatchHostCloses.get(key) === settledClose)
                pendingUnwatchHostCloses.delete(key);
              logger.warn(
                { projectPath: watchedDir, err: err instanceof Error ? err.message : String(err) },
                'project:unwatch deferred host close failed',
              );
            });
          pendingUnwatchHostCloses.set(key, settledClose);
        } else {
          await triggerUnwatchHostClose(watchedDir);
        }
      }
      // Flush pending backup snapshot within bounded 2s budget on unwatch.
      await awaitBoundedNoThrow(
        flushAllPendingForClose(),
        PROJECT_CLOSE_FLUSH_BUDGET_MS,
        'project:unwatch flushAllPendingForClose',
      );
    },
  });
}
