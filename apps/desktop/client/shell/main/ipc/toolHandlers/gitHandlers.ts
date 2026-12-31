/**
 * Git tool handlers — git_status, git_log, git_commit, git_diff, git_create_checkpoint, propose_git_restore
 */
import git from 'isomorphic-git';
import fs from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import { withProjectLock } from '@closure/storage-engine/fs/projectWriteLock';
import { decodeFileToUtf8 } from '@closure/storage-engine/fs/decodeText';
import { notifyUI } from '@closure/shell-core/core/toolNotify';
import type { ToolHandler } from './types';
import { effectApplied } from './effectEvidence';
import {
  computeUnifiedDiff,
  currentBranch,
  getFileAtCommit,
  getGitRoot,
  isGitRepo,
  isProtectedGitRuntimePath,
  stageChangedFiles,
  statusCount,
} from '../gitIpc';
import {
  createMilestoneCheckpoint,
  type MilestoneCheckpointCategory,
} from '../milestoneCheckpointService';
import {
  shouldExcludeChapterFromTrack,
  type ChapterTrackMetadata,
  type NativeReadContext,
} from '@closure/shared-contracts';
import {
  buildProjectChapterTrackMap,
  resolveProjectEffectiveRatingTrack,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { chapterIdOfChapterFilePath } from '../../db/mentionLedgerDegrade';
import { computeChapterGateFromReadContext } from './closureHandlers';
import { enrichFactsWithEpisodeRefs } from '../../db/narrativeReadQualification';
import { readReadContextProjectFacts } from '@closure/storage-engine/fs/readContextProjectFacts';
import * as dbMod from '@closure/storage-engine/db';
import * as projectRepoMod from '@closure/storage-engine/db/projectRepository';
import { getLogger } from '@closure/shell-core/logger';
import {
  collectProjectAdultMaterialRelKeys,
  collectProjectAdultVisualAssetRelKeys,
  collectRestrictedTitlesFromProjectYaml,
  hasRestrictedFrontmatterDocument,
  isProjectFileAdultRestricted,
  isProjectYamlAdultRestricted,
  normalizeRelPathPreserveCase,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';

const GIT_SCOPE_DENIED_GUIDANCE =
  '当前阅读范围或分级轨道不允许访问该版本历史或工作区差异。请确认阅读范围与视角后重试。';
const GIT_REDACTED_COMMIT_MESSAGE = '（已脱敏版本节点）';
const GIT_ADULT_TEXT_RE = /\b(?:r18|adult_only|internal_unlocked|nsfw)\b|里番|成人/i;

function buildGitRefusal(tool: string, reason: string) {
  return {
    title: tool,
    output: GIT_SCOPE_DENIED_GUIDANCE,
    metadata: { ok: false, reason, readContextStatus: 'unavailable' },
  };
}

function createGitScopeGuard(projectDir: string, readContext: NativeReadContext | undefined) {
  if (
    readContext !== undefined &&
    (readContext.h.kind === 'unavailable' || readContext.pov.kind !== 'author')
  ) {
    return {
      denied: true as const,
      reason:
        readContext.h.kind === 'unavailable'
          ? 'read-context-unavailable'
          : 'author-plan-scope-required',
    };
  }
  const projectRoot = fs.existsSync(projectDir)
    ? fs.realpathSync.native(path.resolve(projectDir))
    : path.resolve(projectDir);
  const trackDecision = resolveProjectEffectiveRatingTrack(projectDir, { readContext });
  const allowAdult = trackDecision.allowAdult;
  const isBounded = readContext?.h.kind === 'chapter-bounded';
  const hasRestrictions = !allowAdult || isBounded;
  let trackMap: Map<string, ChapterTrackMetadata> | undefined;
  let trackMapLower: Map<string, ChapterTrackMetadata> | undefined;
  let chapterGate: ReturnType<typeof computeChapterGateFromReadContext> | undefined;
  let adultMaterialKeys: Set<string> | undefined;
  let adultVisualKeys: Set<string> | undefined;
  let projectYamlRestricted: boolean | undefined;
  let restrictedTokens: Set<string> | undefined;

  const getTrackMap = () => (trackMap ??= buildProjectChapterTrackMap(projectDir));
  const lookupTrackMeta = (chId: string): ChapterTrackMetadata | undefined => {
    const map = getTrackMap();
    const exact = map.get(chId);
    if (exact !== undefined) return exact;
    if (!trackMapLower) {
      trackMapLower = new Map();
      for (const [k, v] of map) trackMapLower.set(k.toLowerCase(), v);
    }
    return trackMapLower.get(chId.toLowerCase());
  };
  const getChapterGate = () =>
    (chapterGate ??= computeChapterGateFromReadContext(
      readContext!,
      enrichFactsWithEpisodeRefs(projectDir, readReadContextProjectFacts(projectDir)) ?? {
        episodeOutlines: undefined,
        novelChapters: undefined,
      },
      { projectDir },
    ));
  const makeDbDeps = () => {
    try {
      const getDbFn = typeof dbMod.getDb === 'function' ? dbMod.getDb : undefined;
      const getProjectFn =
        typeof projectRepoMod.getProject === 'function' ? projectRepoMod.getProject : undefined;
      if (!getDbFn || !getProjectFn) return undefined;
      const listProjectsFn = (() => {
        try {
          return typeof projectRepoMod.listProjects === 'function'
            ? projectRepoMod.listProjects
            : undefined;
        } catch {
          return undefined;
        }
      })();
      return {
        getDb: getDbFn,
        getProject: getProjectFn,
        listProjects: listProjectsFn,
        warn: (m: Record<string, unknown>, msg: string) => getLogger().warn(m, msg),
      };
    } catch {
      return undefined;
    }
  };
  const getAdultMaterialKeys = (): Set<string> =>
    (adultMaterialKeys ??= (() => {
      const d = makeDbDeps();
      return d ? collectProjectAdultMaterialRelKeys(projectDir, projectRoot, d) : new Set();
    })());
  const getAdultVisualKeys = (): Set<string> =>
    (adultVisualKeys ??= (() => {
      const d = makeDbDeps();
      return d ? collectProjectAdultVisualAssetRelKeys(projectDir, projectRoot, d) : new Set();
    })());
  const getProjectYamlRestricted = (): boolean =>
    (projectYamlRestricted ??=
      isBounded || (!allowAdult && isProjectYamlAdultRestricted(projectDir)));
  const getRestrictedTokens = (): Set<string> => {
    if (restrictedTokens) return restrictedTokens;
    const tokens = new Set<string>();
    const addToken = (val: unknown) => {
      if (typeof val === 'string' && val.trim().length >= 2) tokens.add(val.trim().toLowerCase());
    };
    const tMap = !allowAdult ? getTrackMap() : undefined;
    if (tMap)
      for (const [id, meta] of tMap)
        if (shouldExcludeChapterFromTrack(meta, trackDecision.track)) addToken(id);
    try {
      const facts = enrichFactsWithEpisodeRefs(projectDir, readReadContextProjectFacts(projectDir));
      const allowedChapters = isBounded ? getChapterGate().allowedChapterIds : undefined;
      const orderedIds = readContext?.presentationOrder.orderedEpisodeIds ?? [];
      const cutoff =
        isBounded && readContext?.h.kind === 'chapter-bounded'
          ? readContext.h.includeTargetPreEdit
            ? readContext.h.targetOrdinal
            : readContext.h.targetOrdinal - 1
          : undefined;
      for (const ch of facts?.novelChapters ?? []) {
        if (
          (tMap && shouldExcludeChapterFromTrack(tMap.get(ch.id), trackDecision.track)) ||
          (allowedChapters !== undefined && !allowedChapters.includes(ch.id))
        ) {
          addToken(ch.id);
          if (Array.isArray(ch.episodeRefs)) ch.episodeRefs.forEach(addToken);
        }
      }
      for (const ep of facts?.episodeOutlines ?? []) {
        const ordIdx = orderedIds.indexOf(ep.id);
        if (
          (tMap && shouldExcludeChapterFromTrack(tMap.get(ep.id), trackDecision.track)) ||
          (cutoff !== undefined && (ordIdx === -1 || ordIdx > cutoff))
        )
          addToken(ep.id);
      }
      for (const title of collectRestrictedTitlesFromProjectYaml(projectDir, tokens))
        addToken(title);
    } catch {
      /* ignore when project.yaml is absent */
    }
    return (restrictedTokens = tokens);
  };

  const isPathRestricted = (rawFilepath: string): boolean => {
    const relKeepCase = normalizeRelPathPreserveCase(rawFilepath);
    const norm = relKeepCase.toLowerCase();
    if (!norm || isProtectedGitRuntimePath(norm)) return true;
    if (!hasRestrictions) return false;
    if (norm === 'project.yaml') return getProjectYamlRestricted();
    if (norm === 'settings/chapter-rule-overrides.json') return true;
    const fullPath = path.resolve(projectRoot, relKeepCase);
    const resolvedPath = fs.existsSync(fullPath) ? fs.realpathSync.native(fullPath) : fullPath;
    const chId = chapterIdOfChapterFilePath(resolvedPath, projectRoot);
    if (chId) {
      if (!allowAdult && shouldExcludeChapterFromTrack(lookupTrackMeta(chId), trackDecision.track))
        return true;
      if (isBounded) {
        const allowed = getChapterGate().allowedChapterIds;
        if (
          allowed !== undefined &&
          !allowed.includes(chId) &&
          !allowed.some((id) => id.toLowerCase() === chId.toLowerCase())
        )
          return true;
      }
    }
    return (
      !allowAdult &&
      isProjectFileAdultRestricted({
        projectDir,
        projectRoot,
        fullPath,
        resolvedPath,
        getAdultMaterialKeys,
        getAdultVisualKeys,
      })
    );
  };

  const matchesRestrictedText = (text: string): boolean => {
    const lower = text.toLowerCase();
    if (!allowAdult && GIT_ADULT_TEXT_RE.test(lower)) return true;
    for (const tok of getRestrictedTokens()) if (lower.includes(tok)) return true;
    return false;
  };

  const sanitizeCommitMessage = (message: string, touchesRestricted: boolean): string => {
    const firstLine = message.trim().split('\n')[0] ?? '';
    if (!hasRestrictions) return firstLine;
    if (touchesRestricted) return GIT_REDACTED_COMMIT_MESSAGE;
    const stripped = !allowAdult
      ? stripRestrictedTextBlocks(firstLine, { stripAuthorOnly: false, stripAdultOnly: true })
      : firstLine;
    return !stripped || stripped !== firstLine.trim() || matchesRestrictedText(firstLine)
      ? GIT_REDACTED_COMMIT_MESSAGE
      : stripped;
  };

  return {
    denied: false as const,
    allowAdult,
    isBounded,
    hasRestrictions,
    isPathRestricted,
    sanitizeCommitMessage,
    isTagRestricted: (tag: string) => hasRestrictions && matchesRestrictedText(tag),
  };
}

async function listCommitChangedPathsSafe(
  root: string,
  parentOid: string | undefined,
  oid: string,
): Promise<string[]> {
  const changed: string[] = [];
  try {
    const trees = parentOid
      ? [git.TREE({ ref: parentOid }), git.TREE({ ref: oid })]
      : [git.TREE({ ref: oid })];
    await git.walk({
      fs,
      dir: root,
      trees,
      map: async (fp, entries) => {
        if (!entries || fp === '.' || isProtectedGitRuntimePath(fp)) return;
        if (parentOid) {
          const [pEntry, cEntry] = entries;
          if (
            (pEntry ? await pEntry.type() : null) === 'tree' &&
            (cEntry ? await cEntry.type() : null) === 'tree'
          )
            return;
          if ((pEntry ? await pEntry.oid() : null) !== (cEntry ? await cEntry.oid() : null))
            changed.push(fp);
        } else if (entries[0] && (await entries[0].type()) === 'blob') {
          changed.push(fp);
        }
      },
    });
  } catch {
    /* Fallback for lightweight unit test mocks */
  }
  return changed;
}

function readWorktreeTextSafe(
  root: string,
  filepath: string,
): { text: string | null; binary: boolean } {
  const fullPath = path.join(root, filepath);
  if (!fs.existsSync(fullPath)) {
    return { text: null, binary: false };
  }
  try {
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) return { text: null, binary: false };
    if (stat.size > 4 * 1024 * 1024) {
      return { text: null, binary: true };
    }
    const buf = fs.readFileSync(fullPath);
    if (buf.includes(0) && !isUtf8(buf)) {
      return { text: null, binary: true };
    }
    return { text: decodeFileToUtf8(buf), binary: false };
  } catch {
    return { text: null, binary: false };
  }
}

async function readCommitBlobSafe(
  root: string,
  oid: string | null,
  filepath: string,
): Promise<{ text: string | null; binary: boolean }> {
  if (!oid) return { text: null, binary: false };
  try {
    const { blob } = await git.readBlob({ fs, dir: root, oid, filepath });
    const buf = Buffer.from(blob);
    if (buf.byteLength > 4 * 1024 * 1024 || (buf.includes(0) && !isUtf8(buf))) {
      return { text: null, binary: true };
    }
    return { text: new TextDecoder().decode(blob), binary: false };
  } catch {
    return { text: null, binary: false };
  }
}

async function isCommitBlobAdultFrontmatter(
  root: string,
  oid: string | null | undefined,
  filepath: string,
): Promise<boolean> {
  if (!oid) return false;
  const side = await readCommitBlobSafe(root, oid, filepath);
  return side.text !== null && hasRestrictedFrontmatterDocument(side.text);
}

export const gitStatusHandler: ToolHandler = async ({ projectDir, readContext }) => {
  assertSafePath(projectDir);
  const guard = createGitScopeGuard(projectDir, readContext);
  if (guard.denied) return buildGitRefusal('git_status', guard.reason);
  const root = await getGitRoot(projectDir);
  const [branch, matrix] = await Promise.all([
    currentBranch(root),
    git.statusMatrix({ fs, dir: root }),
  ]);
  let headOid: string | null | undefined;
  const getHeadOid = async () =>
    headOid === undefined
      ? (headOid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' }).catch(() => null))
      : headOid;
  const files: Array<{ filepath: string; head: number; workdir: number; stage: number }> = [];
  for (const [filepath, head, workdir, stage] of matrix) {
    if (isProtectedGitRuntimePath(filepath) && head === 0 && stage === 0) continue;
    if (head === 1 && workdir === 1 && stage === 1) continue;
    if (guard.isPathRestricted(filepath)) continue;
    if (
      !guard.allowAdult &&
      head === 1 &&
      (workdir === 0 || workdir === 2) &&
      (await isCommitBlobAdultFrontmatter(root, await getHeadOid(), filepath))
    )
      continue;
    files.push({ filepath, head, workdir, stage });
  }
  const lines = files.map(
    (f) =>
      `${(f.head === 0 && f.workdir !== 0 ? 'added' : f.workdir === 0 ? 'deleted' : 'modified').padEnd(8)} ${f.filepath} [H:${f.head} W:${f.workdir} S:${f.stage}]`,
  );
  const header = `当前剧情线: ${branch}`;
  return {
    title: 'git_status',
    output:
      lines.length > 0
        ? `${header}\n${lines.join('\n')}`
        : `${header}\n工作区干净，没有待提交的改动。`,
    metadata: { count: files.length, branch },
  };
};

export const gitLogHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  const { depth = 20, filepath } = params as { depth?: number; filepath?: string };
  assertSafePath(projectDir);
  const guard = createGitScopeGuard(projectDir, readContext);
  if (guard.denied) return buildGitRefusal('git_log', guard.reason);
  const cleanFilter =
    typeof filepath === 'string' && filepath.trim()
      ? filepath.trim().replaceAll('\\', '/').replace(/^\/+/, '')
      : undefined;
  if (cleanFilter && guard.isPathRestricted(cleanFilter))
    return buildGitRefusal('git_log', 'git-path-restricted');
  const root = await getGitRoot(projectDir);
  if (cleanFilter && !guard.allowAdult) {
    const headOid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' }).catch(() => null);
    if (await isCommitBlobAdultFrontmatter(root, headOid, cleanFilter))
      return buildGitRefusal('git_log', 'git-path-restricted');
  }
  const [branch, commits, tags] = await Promise.all([
    currentBranch(root),
    git.log({ fs, dir: root, depth, ...(cleanFilter ? { filepath: cleanFilter } : {}) }),
    git.listTags({ fs, dir: root }).catch(() => [] as string[]),
  ]);
  const tagByOid = new Map<string, string>();
  for (const tag of tags) {
    if (guard.isTagRestricted(tag)) continue;
    try {
      tagByOid.set(await git.resolveRef({ fs, dir: root, ref: `refs/tags/${tag}` }), tag);
    } catch {
      /* ignore */
    }
  }
  const lines: string[] = [];
  for (const c of commits) {
    let touchesRestricted = false;
    if (guard.hasRestrictions) {
      if (
        cleanFilter &&
        !guard.allowAdult &&
        ((await isCommitBlobAdultFrontmatter(root, c.oid, cleanFilter)) ||
          (await isCommitBlobAdultFrontmatter(root, c.commit.parent[0], cleanFilter)))
      ) {
        return buildGitRefusal('git_log', 'git-path-restricted');
      }
      const changed = await listCommitChangedPathsSafe(root, c.commit.parent[0], c.oid);
      if (changed.length > 0) {
        let restrictedCount = 0;
        for (const fp of changed) {
          if (
            guard.isPathRestricted(fp) ||
            (!guard.allowAdult &&
              ((await isCommitBlobAdultFrontmatter(root, c.oid, fp)) ||
                (await isCommitBlobAdultFrontmatter(root, c.commit.parent[0], fp))))
          ) {
            restrictedCount += 1;
          }
        }
        if (restrictedCount === changed.length) continue;
        touchesRestricted = restrictedCount > 0;
      }
    }
    const tag = tagByOid.get(c.oid);
    const dateIso = new Date(c.commit.author.timestamp * 1000)
      .toISOString()
      .slice(0, 16)
      .replace('T', ' ');
    lines.push(
      `${c.oid.slice(0, 7)}${tag ? ` [${tag}]` : ''} ${guard.sanitizeCommitMessage(c.commit.message, touchesRestricted)} (${c.commit.author.name}, ${dateIso})`,
    );
  }
  return {
    title: 'git_log',
    output:
      lines.length > 0
        ? `当前分支: ${branch}\n${lines.join('\n')}`
        : `当前分支: ${branch}（尚无提交）`,
    metadata: { count: lines.length, branch },
  };
};

// 09-21-subagent-bg-decouple W3 + Wave 7 M9 fix:
// Wraps commit in `withProjectLock`, handles deleted files (`workdir === 0`) via `git.remove`
// instead of crashing `git.add`, and skips protected runtime directories (`.closure/`, `.orison/`, `node_modules/`).
export const gitCommitHandler: ToolHandler = async ({ params, projectDir }) => {
  const {
    message,
    author,
    skipIfClean = false,
  } = params as {
    message: string;
    author?: { name: string; email: string };
    skipIfClean?: boolean;
  };
  assertSafePath(projectDir);
  const root = await getGitRoot(projectDir);

  let oid = '';
  let skippedClean = false;
  let stagedCount = 0;

  await withProjectLock(projectDir, async () => {
    const staged = await stageChangedFiles(root);
    stagedCount = staged.changedCount;
    if (skipIfClean && staged.changedCount === 0 && staged.headOid) {
      oid = staged.headOid;
      skippedClean = true;
      return;
    }

    oid = await git.commit({
      fs,
      dir: root,
      message,
      author: author ?? { name: 'Closure Agent', email: 'agent@closure.local' },
    });
  });

  if (skippedClean) {
    return {
      title: 'git_commit',
      output: `工作区无待提交变更，保持当前节点：${oid.slice(0, 7)}`,
      metadata: { oid, skipped: true, reason: 'clean-worktree' },
    };
  }

  notifyUI({ type: 'git:changed', projectPath: projectDir });
  return {
    title: 'git_commit',
    output: `已保存版本节点：${oid.slice(0, 7)} —— ${message}`,
    metadata: { oid, stagedFilesCount: stagedCount },
    ...effectApplied('git_commit'),
  };
};

/**
 * Wave 7 M9: Real line-level unified diff between `baseOid` (default `HEAD`) and `targetOid`
 * (or working tree when `targetOid` is omitted), bounded cleanly to `maxChars`.
 */
export const gitDiffHandler: ToolHandler = async ({ params, projectDir, readContext }) => {
  const {
    filepath,
    baseOid: rawBaseOid,
    fromOid,
    targetOid: rawTargetOid,
    contextLines = 3,
    maxChars = 8_000,
  } = params as {
    filepath?: string;
    baseOid?: string;
    fromOid?: string;
    targetOid?: string;
    contextLines?: number;
    maxChars?: number;
  };
  assertSafePath(projectDir);
  const guard = createGitScopeGuard(projectDir, readContext);
  if (guard.denied) return buildGitRefusal('git_diff', guard.reason);
  const cleanFilter = filepath ? filepath.replaceAll('\\', '/').replace(/^\/+/, '') : undefined;
  if (cleanFilter && guard.isPathRestricted(cleanFilter)) {
    return buildGitRefusal('git_diff', 'git-path-restricted');
  }
  const root = await getGitRoot(projectDir);
  const safeMaxChars = Math.max(512, Math.min(32_000, maxChars));

  let baseOid: string | null = null;
  const requestedBase = rawBaseOid ?? fromOid;
  if (requestedBase) {
    baseOid =
      requestedBase.length === 40
        ? requestedBase
        : await git.expandOid({ fs, dir: root, oid: requestedBase });
  } else {
    try {
      baseOid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' });
    } catch {
      baseOid = null;
    }
  }

  const targetOid = rawTargetOid
    ? rawTargetOid.length === 40
      ? rawTargetOid
      : await git.expandOid({ fs, dir: root, oid: rawTargetOid })
    : null;

  const candidatePaths = new Set<string>();
  if (targetOid) {
    const trees = baseOid
      ? [git.TREE({ ref: baseOid }), git.TREE({ ref: targetOid })]
      : [git.TREE({ ref: targetOid })];
    await git.walk({
      fs,
      dir: root,
      trees,
      map: async (fp, entries) => {
        if (!entries || fp === '.' || isProtectedGitRuntimePath(fp)) return;
        if (cleanFilter && fp !== cleanFilter) return;
        if (baseOid) {
          const [bEntry, tEntry] = entries;
          const bOid = bEntry ? await bEntry.oid() : null;
          const tOid = tEntry ? await tEntry.oid() : null;
          if (bOid !== tOid) candidatePaths.add(fp);
        } else {
          const [tEntry] = entries;
          if (tEntry && (await tEntry.type()) === 'blob') candidatePaths.add(fp);
        }
      },
    });
  } else {
    const matrix = await git.statusMatrix({ fs, dir: root });
    for (const [fp, head, workdir, stage] of matrix) {
      if (isProtectedGitRuntimePath(fp)) continue;
      if (cleanFilter && fp !== cleanFilter) continue;
      if (!rawBaseOid && !fromOid) {
        if (head !== 1 || workdir !== 1 || stage !== 1) {
          candidatePaths.add(fp);
        }
      } else {
        candidatePaths.add(fp);
      }
    }
    if (requestedBase && baseOid) {
      await git.walk({
        fs,
        dir: root,
        trees: [git.TREE({ ref: baseOid })],
        map: async (fp, entries) => {
          if (!entries || fp === '.' || isProtectedGitRuntimePath(fp)) return;
          if (cleanFilter && fp !== cleanFilter) return;
          const [entry] = entries;
          if (entry && (await entry.type()) === 'blob') candidatePaths.add(fp);
        },
      });
    }
  }

  const sortedPaths = [...candidatePaths]
    .filter((fp) => !guard.isPathRestricted(fp))
    .sort((a, b) => a.localeCompare(b));
  const diffBlocks: string[] = [];
  const changedSummaries: Array<{ filepath: string; status: 'added' | 'modified' | 'deleted' }> =
    [];
  let totalChars = 0;
  let truncated = false;

  for (const fp of sortedPaths) {
    const oldSide = await readCommitBlobSafe(root, baseOid, fp);
    const newSide = targetOid
      ? await readCommitBlobSafe(root, targetOid, fp)
      : readWorktreeTextSafe(root, fp);

    if (oldSide.binary || newSide.binary) {
      const status: 'added' | 'modified' | 'deleted' =
        oldSide.text === null && !oldSide.binary
          ? 'added'
          : newSide.text === null && !newSide.binary
            ? 'deleted'
            : 'modified';
      changedSummaries.push({ filepath: fp, status });
      const binBlock = `diff --git a/${fp} b/${fp}\nBinary file ${fp} (${status})`;
      if (totalChars + binBlock.length <= safeMaxChars) {
        diffBlocks.push(binBlock);
        totalChars += binBlock.length + 1;
      } else {
        truncated = true;
      }
      continue;
    }

    if (!guard.allowAdult) {
      const restrictedFrontmatter =
        (oldSide.text !== null && hasRestrictedFrontmatterDocument(oldSide.text)) ||
        (newSide.text !== null && hasRestrictedFrontmatterDocument(newSide.text));
      if (restrictedFrontmatter) {
        if (cleanFilter) return buildGitRefusal('git_diff', 'git-path-restricted');
        continue;
      }
    }

    const oldText =
      oldSide.text !== null && !guard.allowAdult
        ? stripRestrictedTextBlocks(oldSide.text, { stripAuthorOnly: false, stripAdultOnly: true })
        : oldSide.text;
    const newText =
      newSide.text !== null && !guard.allowAdult
        ? stripRestrictedTextBlocks(newSide.text, { stripAuthorOnly: false, stripAdultOnly: true })
        : newSide.text;

    if (oldText === newText) continue;

    const status: 'added' | 'modified' | 'deleted' =
      oldText === null ? 'added' : newText === null ? 'deleted' : 'modified';
    changedSummaries.push({ filepath: fp, status });

    if (truncated) continue;
    const remaining = safeMaxChars - totalChars;
    if (remaining <= 128) {
      truncated = true;
      continue;
    }
    const perFileDiff = computeUnifiedDiff(oldText, newText, fp, {
      contextLines,
      maxChars: remaining,
    });
    if (perFileDiff.diff) {
      diffBlocks.push(perFileDiff.diff);
      totalChars += perFileDiff.diff.length + 1;
    }
    if (perFileDiff.truncated || totalChars >= safeMaxChars) {
      truncated = true;
    }
  }

  if (changedSummaries.length === 0) {
    return {
      title: 'git_diff',
      output: '没有变更。',
      metadata: { count: 0, files: [], truncated: false },
    };
  }

  const summaryHeader = `变更文件（共 ${changedSummaries.length} 个）：${changedSummaries
    .map((item) => `${item.filepath} (${item.status})`)
    .join('、')}`;
  const footer = truncated ? `\n... (Diff 输出已按 ${safeMaxChars} 字符预算截断)` : '';

  return {
    title: 'git_diff',
    output: `${summaryHeader}\n\n${diffBlocks.join('\n\n')}${footer}`,
    metadata: {
      count: changedSummaries.length,
      files: changedSummaries,
      baseOid,
      targetOid,
      truncated,
    },
  };
};

/**
 * Wave 7 M9: Creates a semantic milestone / safety-anchor checkpoint via `milestoneCheckpointService`.
 */
export const gitCreateCheckpointHandler: ToolHandler = async ({ params, projectDir }) => {
  const {
    label,
    message,
    category = 'milestone',
    tag,
    episodeId,
    chapterId,
    allowEmpty = false,
  } = params as {
    label?: string;
    message?: string;
    category?: MilestoneCheckpointCategory;
    tag?: string;
    episodeId?: string;
    chapterId?: string;
    allowEmpty?: boolean;
  };
  assertSafePath(projectDir);
  const resolvedLabel = (label ?? message ?? '').trim() || '创作进度快照';
  const result = await createMilestoneCheckpoint({
    projectPath: projectDir,
    category,
    label: resolvedLabel,
    ...(message?.trim() ? { message: message.trim() } : {}),
    ...(tag?.trim() ? { tag: tag.trim() } : {}),
    ...(episodeId ? { episodeId } : {}),
    ...(chapterId ? { chapterId } : {}),
    allowEmpty,
    author: { name: 'Closure Agent', email: 'agent@closure.local' },
  });

  if (result.skipped) {
    const reasonText =
      result.reason === 'not-git-repo'
        ? '当前项目尚未开启版本管理仓库，已跳过快照创建。'
        : '工作区自上次存档点以来没有新改动，无需创建空节点。';
    return {
      title: 'git_create_checkpoint',
      output: reasonText,
      metadata: { ...result },
    };
  }

  if (!result.committed || !result.oid) {
    return {
      title: 'git_create_checkpoint',
      output: `创建存档点失败：${result.error ?? '未知错误'}`,
      metadata: { ...result },
    };
  }

  const tagSuffix = result.tag ? ` [标签: ${result.tag}]` : '';
  return {
    title: 'git_create_checkpoint',
    output: `已创建语义存档点：${result.oid.slice(0, 7)}${tagSuffix} —— ${result.message}（涉及 ${result.stagedFilesCount ?? 0} 个文件）`,
    metadata: { ...result },
    ...effectApplied('git_create_checkpoint'),
  };
};

/**
 * Wave 7 M9: Proposes a Git timeline restore to the human author.
 *
 * CRITICAL INVARIANT: Strictly read-only! NEVER calls `git.checkout` or mutates any project file
 * or SQLite row, even in `auto` mode. Only returns a structured confirmation card envelope so the
 * human author can review affected files and click confirm in UI (`git:restore-version`).
 */
export const proposeGitRestoreHandler: ToolHandler = async ({
  params,
  projectDir,
  readContext,
}) => {
  const {
    targetOid,
    oid,
    reason = '',
  } = params as { targetOid?: string; oid?: string; reason?: string };
  const rawTargetOid = targetOid ?? oid;
  assertSafePath(projectDir);
  const guard = createGitScopeGuard(projectDir, readContext);
  if (guard.denied) return buildGitRefusal('propose_git_restore', guard.reason);
  if (!rawTargetOid || typeof rawTargetOid !== 'string' || rawTargetOid.trim().length < 4) {
    return {
      title: 'propose_git_restore',
      output: '无法发起版本回退提议：缺少有效的目标节点 OID（targetOid）。',
      metadata: { ok: false, executed: false, error: 'missing-target-oid' },
    };
  }
  if (!(await isGitRepo(projectDir))) {
    return {
      title: 'propose_git_restore',
      output: '当前项目未启用版本管理仓库，无法发起 Git 版本恢复提议。',
      metadata: { ok: false, executed: false, error: 'not-git-repo' },
    };
  }
  const root = await getGitRoot(projectDir);
  let fullOid: string;
  try {
    fullOid =
      rawTargetOid.trim().length === 40
        ? rawTargetOid.trim()
        : await git.expandOid({ fs, dir: root, oid: rawTargetOid.trim() });
  } catch {
    return {
      title: 'propose_git_restore',
      output: `未在项目版本历史中找到节点 "${rawTargetOid}"，请先通过 git_log 核对可用节点。`,
      metadata: { ok: false, executed: false, error: 'target-oid-not-found' },
    };
  }
  const targetCommit = await git.readCommit({ fs, dir: root, oid: fullOid });
  let targetCommitTouchedRestricted = false;
  if (guard.hasRestrictions) {
    const commitChanged = await listCommitChangedPathsSafe(
      root,
      targetCommit.commit.parent[0],
      fullOid,
    );
    if (commitChanged.length > 0) {
      let restrictedCommitFiles = 0;
      for (const fp of commitChanged) {
        if (
          guard.isPathRestricted(fp) ||
          (!guard.allowAdult &&
            ((await isCommitBlobAdultFrontmatter(root, fullOid, fp)) ||
              (await isCommitBlobAdultFrontmatter(root, targetCommit.commit.parent[0], fp))))
        ) {
          restrictedCommitFiles += 1;
        }
      }
      if (restrictedCommitFiles === commitChanged.length)
        return buildGitRefusal('propose_git_restore', 'git-path-restricted');
      targetCommitTouchedRestricted = restrictedCommitFiles > 0;
    }
  }
  const [branch, rawDirtyCount, headOid, tags] = await Promise.all([
    currentBranch(root),
    statusCount(root),
    git.resolveRef({ fs, dir: root, ref: 'HEAD' }).catch(() => null),
    git.listTags({ fs, dir: root }).catch(() => [] as string[]),
  ]);
  let targetTag: string | undefined;
  for (const tag of tags) {
    if (guard.isTagRestricted(tag)) continue;
    try {
      if ((await git.resolveRef({ fs, dir: root, ref: `refs/tags/${tag}` })) === fullOid) {
        targetTag = tag;
        break;
      }
    } catch {
      /* ignore */
    }
  }
  const affectedMap = new Map<string, 'added' | 'modified' | 'deleted'>();
  if (headOid) {
    await git.walk({
      fs,
      dir: root,
      trees: [git.TREE({ ref: headOid }), git.TREE({ ref: fullOid })],
      map: async (fp, entries) => {
        if (!entries || fp === '.' || isProtectedGitRuntimePath(fp)) return;
        const [curEntry, targetEntry] = entries;
        const curBlobOid = curEntry ? await curEntry.oid() : null;
        const targetBlobOid = targetEntry ? await targetEntry.oid() : null;
        if (curBlobOid === targetBlobOid) return;
        affectedMap.set(
          fp,
          !curBlobOid && targetBlobOid
            ? 'added'
            : curBlobOid && !targetBlobOid
              ? 'deleted'
              : 'modified',
        );
      },
    });
  }
  const matrix = await git.statusMatrix({ fs, dir: root });
  let safeDirtyCount = 0;
  for (const [fp, head, workdir, stage] of matrix) {
    if (isProtectedGitRuntimePath(fp) || (head === 1 && workdir === 1 && stage === 1)) continue;
    const isRestrictedDirty =
      guard.hasRestrictions &&
      (guard.isPathRestricted(fp) ||
        (!guard.allowAdult &&
          head === 1 &&
          (await isCommitBlobAdultFrontmatter(root, headOid, fp))));
    if (!isRestrictedDirty) safeDirtyCount += 1;
    const atTarget = await getFileAtCommit(root, fullOid, fp);
    const inWorktree = readWorktreeTextSafe(root, fp);
    if (atTarget === null && workdir !== 0) affectedMap.set(fp, 'deleted');
    else if (atTarget !== null && workdir === 0) affectedMap.set(fp, 'added');
    else if (atTarget !== inWorktree.text) affectedMap.set(fp, 'modified');
  }
  let omittedRestricted = false;
  const affectedFiles: Array<{ filepath: string; status: 'added' | 'modified' | 'deleted' }> = [];
  for (const [filepath, status] of [...affectedMap.entries()].sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    if (
      guard.hasRestrictions &&
      (guard.isPathRestricted(filepath) ||
        (!guard.allowAdult &&
          ((await isCommitBlobAdultFrontmatter(root, headOid, filepath)) ||
            (await isCommitBlobAdultFrontmatter(root, fullOid, filepath)))))
    ) {
      omittedRestricted = true;
      continue;
    }
    affectedFiles.push({ filepath, status });
  }
  const dirtyFileCount = guard.hasRestrictions ? safeDirtyCount : rawDirtyCount;
  const affectedChapterIds = affectedFiles
    .filter((f) => /^chapters\/[^/]+\.md$/i.test(f.filepath))
    .map((f) => path.basename(f.filepath).replace(/\.md$/i, ''));
  const touchesProjectYaml = affectedFiles.some((f) => f.filepath === 'project.yaml');
  const touchesAtlas = affectedFiles.some((f) => f.filepath === 'maps/atlas.json');
  const targetMessage = guard.hasRestrictions
    ? guard.sanitizeCommitMessage(
        targetCommit.commit.message,
        targetCommitTouchedRestricted || omittedRestricted,
      )
    : targetCommit.commit.message.trim();
  const targetTimestamp = targetCommit.commit.author.timestamp;
  const summaryLines = [
    '已生成版本恢复确认卡（等待作者确认，尚未修改任何文件）：',
    `- 目标节点：${fullOid.slice(0, 7)}${targetTag ? ` [${targetTag}]` : ''}「${targetMessage.split('\n')[0]}」`,
    `- 当前分支：${branch}（当前有 ${dirtyFileCount} 个未提交改动，恢复前系统会自动保存保护快照）`,
    `- 恢复将影响：${affectedFiles.length} 个文件（其中章节 ${affectedChapterIds.length} 章${touchesProjectYaml ? '，含设定/大纲 project.yaml' : ''}${touchesAtlas ? '，含世界地图 atlas.json' : ''}）`,
    ...(reason.trim() ? [`- 提议原因：${reason.trim()}`] : []),
    '请作者在界面上的版本恢复确认卡片中点击「确认恢复到此版本」后执行。',
  ];
  return {
    title: `propose_git_restore: ${fullOid.slice(0, 7)}`,
    output: summaryLines.join('\n'),
    metadata: {
      ok: true,
      proposalType: 'git_restore_proposal',
      type: 'git_restore_proposal',
      requiresAuthorConfirmation: true,
      executed: false,
      targetOid: fullOid,
      shortOid: fullOid.slice(0, 7),
      targetMessage,
      targetTimestamp,
      ...(targetTag ? { targetTag } : {}),
      currentBranch: branch,
      headOid,
      dirtyFileCount,
      affectedFiles,
      affectedChapterIds,
      touchesProjectYaml,
      touchesAtlas,
      reason: reason.trim(),
    },
  };
};
