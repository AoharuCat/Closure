import {
  gitRestoreInputSchema,
  gitRestoreResultSchema,
  type GitBranchInfo,
  type GitBranchListResult,
  type GitBranchSwitchInput,
  type GitBranchSwitchResult,
  type GitCommitEntry,
  type GitFileAtCommitDetail,
  type GitFileDiff,
  type GitFileDiffAtCommitInput,
  type GitRestoreInput,
  type GitRestoreResult,
} from '@closure/shared-contracts';
import { callDesktop, callDesktopOptional, getDesktopNamespace } from './callDesktop';

export const GIT_BRANCH_CHANGED_EVENT = 'closure:git-branch-changed';
export const OPEN_TIMELINE_BRANCH_SWITCHER_EVENT = 'closure:open-timeline-branch-switcher';

let pendingBranchSwitcherOpen = false;

export function emitGitBranchChanged(projectPath: string, branch?: string): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent(GIT_BRANCH_CHANGED_EVENT, { detail: { projectPath, branch } }),
    );
  }
}

export function requestTimelineBranchSwitcherOpen(): void {
  pendingBranchSwitcherOpen = true;
  if (typeof window !== 'undefined')
    window.dispatchEvent(new CustomEvent(OPEN_TIMELINE_BRANCH_SWITCHER_EVENT));
}

export function consumePendingTimelineBranchSwitcherRequest(): boolean {
  const wasPending = pendingBranchSwitcherOpen;
  pendingBranchSwitcherOpen = false;
  return wasPending;
}

export const isIfBranchName = (branch: string | null | undefined): boolean =>
  Boolean(branch && (branch.startsWith('if/') || branch.startsWith('if-')));

export function isNonDefaultProjectBranch(branch: string | null | undefined): boolean {
  const trimmed = branch?.trim() ?? '';
  return trimmed.length > 0 && trimmed !== 'main' && trimmed !== 'master' && trimmed !== 'HEAD';
}

export function toIfBranchSlug(rawName: string, ensureIfPrefix = true): string {
  const trimmed = String(rawName ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\s+/g, '-');
  if (!trimmed) return '';
  if (
    ensureIfPrefix &&
    trimmed !== 'main' &&
    trimmed !== 'master' &&
    !trimmed.startsWith('if/') &&
    !trimmed.startsWith('if-')
  ) {
    return `if/${trimmed}`;
  }
  return trimmed;
}

const buildFallbackBranchInfos = (
  names: readonly string[],
  activeBranch: string,
): GitBranchInfo[] =>
  names.map((name) => ({
    name,
    headOid: '',
    isCurrent: name === activeBranch,
    isIfBranch: isIfBranchName(name),
    displayLabel: name,
  }));

export const gitIsRepo = async (projectDir: string): Promise<boolean> =>
  Boolean(await callDesktopOptional('git', 'gitIsRepo', projectDir));
export const gitInit = async (projectDir: string): Promise<{ initialized: boolean }> =>
  (await callDesktopOptional('git', 'gitInit', projectDir)) ?? { initialized: false };
export const gitLog = async (projectDir: string, limit = 50): Promise<GitCommitEntry[]> =>
  (await callDesktopOptional('git', 'gitLog', projectDir, limit)) ?? [];

export async function gitListBranches(projectDir: string): Promise<string[]>;
export async function gitListBranches(
  projectDir: string,
  options: { detailed: true },
): Promise<GitBranchListResult>;
export async function gitListBranches(
  projectDir: string,
  options?: { detailed?: boolean },
): Promise<string[] | GitBranchListResult> {
  const git = getDesktopNamespace('git');
  if (options?.detailed) {
    if (git?.gitListBranches) {
      const res = await git.gitListBranches(projectDir, { detailed: true });
      if (Array.isArray(res)) {
        const active = (await git.gitCurrentBranch?.(projectDir)) ?? 'HEAD';
        return { currentBranch: active, branches: buildFallbackBranchInfos(res, active) };
      }
      return res;
    }
    return { currentBranch: 'HEAD', branches: [] };
  }
  const res = await git?.gitListBranches?.(projectDir);
  if (Array.isArray(res)) return res;
  if (res && typeof res === 'object' && Array.isArray((res as GitBranchListResult).branches)) {
    return (res as GitBranchListResult).branches.map((b) => b.name);
  }
  return [];
}

export const gitBranchList = (projectDir: string): Promise<GitBranchListResult> =>
  gitListBranches(projectDir, { detailed: true });
export const gitCurrentBranch = async (projectDir: string): Promise<string> =>
  (await callDesktopOptional('git', 'gitCurrentBranch', projectDir)) ?? 'HEAD';
export const gitCommitDiff = async (projectDir: string, oid: string): Promise<GitFileDiff[]> =>
  (await callDesktopOptional('git', 'gitCommitDiff', projectDir, oid)) ?? [];
export const gitCreateNode = async (
  projectDir: string,
  message: string,
  tag?: string,
): Promise<void> => {
  await callDesktopOptional('git', 'gitCreateNode', projectDir, message, tag);
};
export async function gitCheckoutBranch(projectDir: string, branch: string): Promise<void> {
  await callDesktopOptional('git', 'gitCheckoutBranch', projectDir, branch);
  emitGitBranchChanged(projectDir, branch);
}
export async function gitSwitchBranch(input: GitBranchSwitchInput): Promise<GitBranchSwitchResult> {
  const fn = getDesktopNamespace('git')?.gitSwitchBranch;
  if (!fn) throw new Error('git-branch-switch:bridge-unavailable');
  const result = await fn(input);
  if (result.ok) emitGitBranchChanged(input.projectPath, result.currentBranch);
  return result;
}
export async function gitFileDiffAtCommit(
  input: GitFileDiffAtCommitInput,
): Promise<GitFileAtCommitDetail | null> {
  const git = getDesktopNamespace('git');
  if (git?.gitFileDiffAtCommit) return git.gitFileDiffAtCommit(input);
  if (git?.gitFileAtCommit) {
    const content = await git.gitFileAtCommit(input.projectPath, input.oid, input.filepath);
    return content === null
      ? null
      : {
          filepath: input.filepath,
          oid: input.oid,
          parentOid: null,
          status: 'modified',
          content,
          parentContent: null,
          unifiedDiff: '',
          truncated: false,
        };
  }
  return null;
}

export async function gitFileAtCommit(
  projectDir: string,
  oid: string,
  filepath: string,
): Promise<string | null>;
export async function gitFileAtCommit(
  projectDir: string,
  oid: string,
  filepath: string,
  options: { includeDiff: true; contextLines?: number; maxChars?: number },
): Promise<GitFileAtCommitDetail | null>;
export async function gitFileAtCommit(
  projectDir: string,
  oid: string,
  filepath: string,
  options?: { includeDiff?: boolean; contextLines?: number; maxChars?: number },
): Promise<string | GitFileAtCommitDetail | null> {
  if (options?.includeDiff) {
    return gitFileDiffAtCommit({
      projectPath: projectDir,
      oid,
      filepath,
      contextLines: options.contextLines,
      maxChars: options.maxChars,
    });
  }
  const git = getDesktopNamespace('git');
  if (git?.gitFileAtCommit) return git.gitFileAtCommit(projectDir, oid, filepath);
  if (git?.gitFileDiffAtCommit)
    return (
      (await git.gitFileDiffAtCommit({ projectPath: projectDir, oid, filepath }))?.content ?? null
    );
  return null;
}

export async function gitRestoreVersion(input: GitRestoreInput): Promise<GitRestoreResult> {
  const request = gitRestoreInputSchema.parse(input);
  if (!getDesktopNamespace('git')?.gitRestoreVersion)
    throw new Error('git-restore:bridge-unavailable');
  const result = gitRestoreResultSchema.parse(
    await callDesktop('git', 'gitRestoreVersion', request),
  );
  if (
    result.projectPath !== request.projectPath ||
    result.actionId !== request.actionId ||
    result.selectedOid !== request.targetOid
  ) {
    throw new Error('git-restore:response-mismatch');
  }
  return result;
}

export const gitCreateBranch = async (
  projectDir: string,
  name: string,
  startOid: string,
): Promise<void> => {
  await callDesktopOptional('git', 'gitCreateBranch', projectDir, name, startOid);
};
export const gitStatusCount = async (projectDir: string): Promise<number> =>
  (await callDesktopOptional('git', 'gitStatusCount', projectDir)) ?? 0;
