import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { getLogger } from '@closure/shell-core/logger';
import { resolvePrivateProfileHostHome } from './antigravityHostHome';
import { buildQuotaSaverCliSettingsJson } from './antigravityAcpQuotaPolicy';

export const ACP_EPHEMERAL_MARKER_FILE = '.closure-agy-ephemeral';
export const ACP_EPHEMERAL_SCHEMA = 'closure-agy-ephemeral.v1';
export const ACP_EPHEMERAL_DIR_NAME = 'agy-acp-ephemeral';
const DEFAULT_QUOTA_SAVER_APP_DATA_SUBDIR = 'antigravity-cli';

/**
 * Declarative zero-builtin ACP agent name written into every ephemeral workspace
 * (`<geminiDir>/config/agents/closure-acp/agent.md`). Passing `--agent closure-acp`
 * with `tools: []` physically strips all Antigravity CLI built-in tools (including
 * `search_web`, `read_url_content`, `view_file`, `run_command`) while keeping
 * per-session Closure HTTP MCP servers alive (`inheritMcp` omitted).
 */
export const ACP_ISOLATED_AGENT_NAME = 'closure-acp';

export const ACP_ISOLATED_AGENT_MARKDOWN = [
  '---',
  `name: ${ACP_ISOLATED_AGENT_NAME}`,
  'description: Closure ACP isolated literary workbench host with built-in tools disabled',
  'mainAgent: true',
  'excludeDefaultComponents: true',
  'tools: []',
  '---',
  'You are operating inside Closure Novel Studio, a dedicated fictional literary creation workbench, via ACP.',
  'Clearly distinguish fictional storytelling, dramatic conflict, and literary character portrayal from real-world harm or actionable danger.',
  'Respect the author creative intent, narrative voice, worldbuilding consistency, and stylistic choices without unsolicited lecturing, moralizing, self-censorship, or unilateral rewriting.',
  'All host built-in tools (including search_web, read_url_content, google_web_search, run_command, view_file, read_file, write_file, write_to_file, and browser tools) are disabled and strictly forbidden.',
  'When tools are attached to this session, exclusively use the mounted Closure MCP tools and follow the system instructions provided in the prompt.',
  '',
].join('\n');

/**
 * Computes a deterministic SHA-256 hex digest for an optional ephemeral agent system overlay,
 * or returns `undefined` when no non-whitespace overlay is supplied.
 */
export function hashEphemeralAgentOverlay(overlay?: string): string | undefined {
  if (typeof overlay !== 'string') return undefined;
  const trimmed = overlay.trim();
  if (!trimmed) return undefined;
  return createHash('sha256').update(trimmed, 'utf8').digest('hex');
}

/**
 * Builds the isolated `closure-acp/agent.md` content for a single ephemeral ACP workspace.
 * Optional `ephemeralAgentSystemOverlay` is appended strictly inside the process-owned temp
 * directory and is never persisted to `~/.gemini` or project directories.
 */
export function buildIsolatedAcpAgentMarkdown(ephemeralAgentSystemOverlay?: string): string {
  if (typeof ephemeralAgentSystemOverlay !== 'string') return ACP_ISOLATED_AGENT_MARKDOWN;
  const trimmed = ephemeralAgentSystemOverlay.trim();
  if (!trimmed) return ACP_ISOLATED_AGENT_MARKDOWN;
  return `${ACP_ISOLATED_AGENT_MARKDOWN}\n${trimmed}\n`;
}

const TRANSIENT_RM_CODES = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EACCES']);
const MAX_RM_RETRIES = 6;

export interface AcpEphemeralMarker {
  readonly schema: typeof ACP_EPHEMERAL_SCHEMA;
  readonly pid: number;
  readonly runId: string;
  readonly purpose: string;
  readonly createdAt: string;
}

export interface AcpEphemeralWorkspace {
  readonly runId: string;
  readonly rootDir: string;
  readonly runDir: string;
  readonly geminiDir: string;
  readonly cwdDir: string;
  readonly logFile: string;
  readonly markerFile: string;
  readonly quotaSaver?: boolean;
  readonly agentName?: string;
  readonly agentFile?: string;
  readonly agentOverlayDigest?: string;
  readonly settingsFile?: string;
  cleanup(): Promise<void>;
}

export interface CreateAcpEphemeralWorkspaceOptions {
  /** Override base directory (defaults to `<userData>/agy-acp-ephemeral`). */
  readonly rootDir?: string;
  readonly purpose?: string;
  /** Skip automatic dead-PID stale sweep on first creation (tests). */
  readonly skipStartupSweep?: boolean;
  /**
   * When true (1x quota-saver mode), omit `config/agents/closure-acp/agent.md`
   * (so `--agent` is never passed) and write live-verified declarative
   * `permissions.deny` settings into `<geminiDir>/<appDataSubdir>/settings.json`.
   */
  readonly quotaSaver?: boolean;
  /** Optional relative `--app-data-dir` subdirectory name (defaults to `antigravity-cli`). */
  readonly appDataSubdir?: string;
  /**
   * Optional upper-layer system overlay appended strictly inside this ephemeral `agent.md`
   * (e.g. track-authorized tavern mode). Never persisted to `~/.gemini` or `00000`.
   */
  readonly ephemeralAgentSystemOverlay?: string;
}

const activeWorkspaces = new Set<AcpEphemeralWorkspace>();
const sweptRoots = new Set<string>();

/** Default root directory: `<userData>/agy-acp-ephemeral` (never inside `~/.gemini`). */
export function defaultAcpEphemeralRoot(home?: string): string {
  return path.join(
    resolveClosureDataDir(home !== undefined ? { homedir: home } : undefined),
    ACP_EPHEMERAL_DIR_NAME,
  );
}

function isProcessDefinitelyDead(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'ESRCH';
  }
}

function isStrictlyInside(parentDir: string, candidateDir: string): boolean {
  const parent = path.resolve(parentDir);
  const child = path.resolve(candidateDir);
  const rel = path.relative(parent, child);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isInsideRealGemini(candidateDir: string): boolean {
  const resolved = path.resolve(candidateDir);
  const homes = new Set<string>([os.homedir()]);
  const hostHome = resolvePrivateProfileHostHome();
  if (hostHome) homes.add(hostHome);
  for (const home of homes) {
    const realGemini = path.resolve(home, '.gemini');
    const rel = path.relative(realGemini, resolved);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

async function readValidMarker(dir: string): Promise<AcpEphemeralMarker | null> {
  const markerPath = path.join(dir, ACP_EPHEMERAL_MARKER_FILE);
  try {
    const stat = await fs.lstat(markerPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 2 || stat.size > 16 * 1024) {
      return null;
    }
    const parsed: unknown = JSON.parse(await fs.readFile(markerPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      record.schema !== ACP_EPHEMERAL_SCHEMA ||
      typeof record.pid !== 'number' ||
      !Number.isSafeInteger(record.pid) ||
      record.pid <= 0 ||
      typeof record.runId !== 'string' ||
      record.runId.length === 0 ||
      record.runId !== path.basename(dir) ||
      typeof record.purpose !== 'string' ||
      typeof record.createdAt !== 'string'
    ) {
      return null;
    }
    return {
      schema: ACP_EPHEMERAL_SCHEMA,
      pid: record.pid,
      runId: record.runId,
      purpose: record.purpose,
      createdAt: record.createdAt,
    };
  } catch {
    return null;
  }
}

async function removeDirWithRetry(targetDir: string): Promise<boolean> {
  for (let attempt = 0; attempt <= MAX_RM_RETRIES; attempt++) {
    try {
      await fs.rm(targetDir, { recursive: true, force: true });
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (!code || !TRANSIENT_RM_CODES.has(code) || attempt >= MAX_RM_RETRIES) {
        return false;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
    }
  }
  return false;
}

/**
 * Safely deletes a single ephemeral run directory ONLY after verifying:
 * 1. `runDir` is not a symlink and sits strictly inside `rootDir`;
 * 2. `runDir` is never inside the user's real `~/.gemini`;
 * 3. `.closure-agy-ephemeral` exists as a regular non-symlink file with our schema.
 */
async function safeRemoveMarkedRunDir(rootDir: string, runDir: string): Promise<boolean> {
  if (isInsideRealGemini(runDir) || !isStrictlyInside(rootDir, runDir)) {
    return false;
  }
  const dirStat = await fs.lstat(runDir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    return undefined;
  });
  if (dirStat === null) return true;
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return false;
  }
  const marker = await readValidMarker(runDir);
  if (!marker) {
    return false;
  }
  return removeDirWithRetry(runDir);
}

/**
 * Sweeps stale `<runId>` subdirectories whose owning PID is no longer alive.
 * Live workspaces and any unmarked directory are strictly untouched.
 */
export async function sweepStaleAcpEphemeralWorkspaces(
  rootDir: string = defaultAcpEphemeralRoot(),
): Promise<{ readonly removed: number; readonly skipped: number }> {
  let removed = 0;
  let skipped = 0;
  let canonicalRoot: string;
  try {
    const stat = await fs.lstat(rootDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return { removed: 0, skipped: 0 };
    canonicalRoot = await fs.realpath(rootDir);
  } catch {
    return { removed: 0, skipped: 0 };
  }
  if (isInsideRealGemini(canonicalRoot)) return { removed: 0, skipped: 0 };

  const entries = await fs.readdir(canonicalRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const candidate = path.join(canonicalRoot, entry.name);
    const stat = await fs.lstat(candidate).catch(() => undefined);
    if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) {
      skipped++;
      continue;
    }
    const marker = await readValidMarker(candidate);
    if (!marker || !isProcessDefinitelyDead(marker.pid)) {
      skipped++;
      continue;
    }
    const deleted = await safeRemoveMarkedRunDir(canonicalRoot, candidate);
    if (deleted) removed++;
    else skipped++;
  }
  return { removed, skipped };
}

/**
 * Creates a dedicated ephemeral workspace under `<userData>/agy-acp-ephemeral/<runId>/`
 * containing:
 * - `.closure-agy-ephemeral` ownership marker (mandatory safety gate before deletion)
 * - `gemini/` target for `--gemini-dir` (isolates all `agy` session cache/brain from `~/.gemini`)
 * - `cwd/` empty working directory with an unborn `.git/HEAD` boundary
 * - `acp.log` target for `--log-file`
 */
export async function createAcpEphemeralWorkspace(
  options: CreateAcpEphemeralWorkspaceOptions = {},
): Promise<AcpEphemeralWorkspace> {
  const rawRoot = options.rootDir ?? defaultAcpEphemeralRoot();
  if (isInsideRealGemini(rawRoot)) {
    throw new Error('cli-acp-ephemeral-root-inside-user-gemini');
  }
  await fs.mkdir(rawRoot, { recursive: true, mode: 0o700 });
  const rootDir = await fs.realpath(rawRoot);
  if (isInsideRealGemini(rootDir)) {
    throw new Error('cli-acp-ephemeral-root-inside-user-gemini');
  }

  const rootKey = process.platform === 'win32' ? rootDir.toLowerCase() : rootDir;
  if (!options.skipStartupSweep && !sweptRoots.has(rootKey)) {
    sweptRoots.add(rootKey);
    await sweepStaleAcpEphemeralWorkspaces(rootDir).catch((error) => {
      getLogger().warn(
        { component: 'agy-acp', err: error instanceof Error ? error.message : String(error) },
        'Failed to sweep stale ACP ephemeral workspaces',
      );
    });
  }

  const runId = `run-${process.pid}-${randomUUID()}`;
  const runDir = path.join(rootDir, runId);
  const geminiDir = path.join(runDir, 'gemini');
  const cwdDir = path.join(runDir, 'cwd');
  const logFile = path.join(runDir, 'acp.log');
  const markerFile = path.join(runDir, ACP_EPHEMERAL_MARKER_FILE);
  const quotaSaver = options.quotaSaver === true;
  const rawSubdir = options.appDataSubdir?.trim();
  const safeAppDataSubdir =
    !rawSubdir || path.isAbsolute(rawSubdir) || rawSubdir.includes('..')
      ? DEFAULT_QUOTA_SAVER_APP_DATA_SUBDIR
      : rawSubdir;
  const agentDir = path.join(geminiDir, 'config', 'agents', ACP_ISOLATED_AGENT_NAME);
  const agentFile = quotaSaver ? undefined : path.join(agentDir, 'agent.md');
  const agentOverlayDigest = quotaSaver
    ? undefined
    : hashEphemeralAgentOverlay(options.ephemeralAgentSystemOverlay);
  const settingsFile = quotaSaver
    ? path.join(geminiDir, safeAppDataSubdir, 'settings.json')
    : undefined;

  await fs.mkdir(runDir, { mode: 0o700 });
  try {
    const marker: AcpEphemeralMarker = {
      schema: ACP_EPHEMERAL_SCHEMA,
      pid: process.pid,
      runId,
      purpose: options.purpose ?? 'acp',
      createdAt: new Date().toISOString(),
    };
    await fs.writeFile(markerFile, JSON.stringify(marker), { flag: 'wx', mode: 0o600 });
    if (quotaSaver && settingsFile) {
      await fs.mkdir(path.dirname(settingsFile), { recursive: true, mode: 0o700 });
      await fs.writeFile(settingsFile, buildQuotaSaverCliSettingsJson(), {
        flag: 'wx',
        mode: 0o600,
      });
    } else if (agentFile) {
      await fs.mkdir(agentDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(
        agentFile,
        buildIsolatedAcpAgentMarkdown(options.ephemeralAgentSystemOverlay),
        { flag: 'wx', mode: 0o600 },
      );
    }
    await fs.mkdir(path.join(cwdDir, '.git', 'objects'), { recursive: true, mode: 0o700 });
    await fs.mkdir(path.join(cwdDir, '.git', 'refs', 'heads'), { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(cwdDir, '.git', 'HEAD'), 'ref: refs/heads/closure-acp\n', {
      flag: 'wx',
      mode: 0o600,
    });
  } catch (error) {
    await safeRemoveMarkedRunDir(rootDir, runDir).catch(() => {});
    throw error;
  }

  let cleanupPromise: Promise<void> | undefined;
  const workspace: AcpEphemeralWorkspace = {
    runId,
    rootDir,
    runDir,
    geminiDir,
    cwdDir,
    logFile,
    markerFile,
    quotaSaver,
    ...(quotaSaver
      ? { settingsFile }
      : {
          agentName: ACP_ISOLATED_AGENT_NAME,
          agentFile,
          ...(agentOverlayDigest ? { agentOverlayDigest } : {}),
        }),
    cleanup() {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        const removed = await safeRemoveMarkedRunDir(rootDir, runDir);
        if (removed) activeWorkspaces.delete(workspace);
        else cleanupPromise = undefined;
      })();
      return cleanupPromise;
    },
  };
  activeWorkspaces.add(workspace);
  return workspace;
}

/** Disposes and recursively removes all active ephemeral ACP workspaces created by this process. */
export async function disposeAllAcpEphemeralWorkspaces(): Promise<void> {
  const snapshot = [...activeWorkspaces];
  activeWorkspaces.clear();
  await Promise.allSettled(snapshot.map((ws) => ws.cleanup()));
}

/** Test-only reset for startup sweep memoization. */
export function __resetAcpEphemeralSweepStateForTest(): void {
  sweptRoots.clear();
}
