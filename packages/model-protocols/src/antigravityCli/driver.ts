import { readNamespaceEnvironment } from '@closure/shared-contracts/contracts/namespace-env';
import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  isDetachedProcessGroupSupported,
  terminateProcessTree,
  type GenerationUsage,
  type ResolvedModel,
  type TextGenerationRequest,
  type TextGenerationResponse,
} from '@closure/shared-contracts';
import type { GenerationDelta, ProtocolCallContext } from '../types';
import {
  ProtocolContextOverflowError,
  ProtocolHttpError,
  ProtocolNotImplementedError,
  ProtocolSchemaError,
  isContextOverflowError,
} from '../errors';
import type { CliUsageCounters } from './events';
import {
  findPermissionSoftDenySubject,
  hasMcpPermissionSoftDeny,
  isMcpPermissionSubject,
} from './permissionSoftDeny';
import type { AgyPoolDeps, CliChild } from './sessions';

// ── 错误分类表（design §3.7，喂桥与回退链）──

/**
 * CLI 凭据缺失的短语族判定（错误分类与 shell 侧 `agy models` 未登录检测
 * 共用同一词表——两处判定不得各自漂移）。三类信号形态：交互登录引导
 *（Authentication required…）、登录等待超时（authentication failed or timed out…）、
 * 裸 401 状态行（status: 401）。
 */
export function isAuthError(text: string): boolean {
  return /authenticat|auth required|not logged in|login required|status: ?401\b/i.test(text);
}

/**
 * CLI 内置工具权限自动拒绝的短语族判定（子串取自 agy headless 拒绝通知的稳定原文）：
 * headless print 模式弹不出权限窗，agy 对模型调用的内置工具（command/浏览器/搜索类）
 * 一律自动拒绝并在 stderr 打通知，turn 仍以 SUCCESS 零文本收尾。
 *
 * R6/F9 单源主语分派（先于旧短语族）：文本命中**权限软拒主体**时按主体归族——主体
 * 'mcp' = MCP 工具预授权被拒（桥侧 soft-denied 诊断路径），**绝不**判成内置工具族
 *（旧针 `cannot prompt for` 把 MCP 软拒通知一并卷进来 → 用户面拿到归因错误的指引）；
 * 其它主体（command/read_file/…）= 内置工具被权限拦下，属本族。主体判据单源 =
 * permissionSoftDeny.ts（桥侧三针同源——两车道不漂移），**含 CR-3 去装饰归一与 MCP
 * 主体优先**：haystack 同时含两类主体时以 MCP 为准（显式规则，非文本位置首次命中）。
 * 无主体形态回落旧三子串。
 */
export function isBuiltinToolAutoDeny(text: string): boolean {
  const subject = findPermissionSoftDenySubject(text);
  if (subject !== undefined) return !isMcpPermissionSubject(subject);
  return /no output produced|auto-denied|cannot prompt for/i.test(text);
}

/**
 * 空 SUCCESS 错误的判定缝：终态 status='EMPTY'（SUCCESS 收尾但零文本）时挂在错误对象上的内部标记。
 */
export function isCliEmptySuccessError(err: unknown): boolean {
  return (
    err instanceof Error && (err as Error & { cliEmptySuccess?: boolean }).cliEmptySuccess === true
  );
}

/**
 * 计量读缝（C3.1 M1，textUsageMetering.ts 失败行消费）：错误对象旁挂的 attempt usage——
 * 已知则记、未知 undefined（CR-18 v2「未知才 ABSENT」）。
 */
export function readCliAttemptUsage(err: unknown): GenerationUsage | undefined {
  return err instanceof Error
    ? (err as Error & { cliAttemptUsage?: GenerationUsage }).cliAttemptUsage
    : undefined;
}

function isQuotaError(text: string): boolean {
  return /quota|rate.?limit|429|too many requests/i.test(text);
}

function isInvalidModelError(text: string): boolean {
  return /invalid model|unknown model|model not (found|supported)/i.test(text);
}

const CLI_AUTH_GUIDANCE_MESSAGE =
  'antigravity-cli authentication failed: the CLI is not logged in or its login has expired. Run the agy CLI in a terminal to complete the interactive login, then retry.';

const CLI_TOOL_AUTO_DENY_GUIDANCE_MESSAGE =
  'antigravity-cli turn produced no output: the model invoked a built-in agy tool (command/browser/search family) that headless mode cannot prompt permissions for, so it was auto-denied. Built-in tools cannot be granted in headless runs; file, story-data and web work must go through the MCP bridge tools provided to this session.';

const CLI_MCP_SOFT_DENY_GUIDANCE_MESSAGE =
  "antigravity-cli turn produced no output: the model called an MCP bridge tool that this session's pre-authorization rules deny, and headless mode cannot prompt for permission, so the call was auto-denied. This is a session authorization fact, not a model failure — switching models hits the same wall. Review the MCP tool-bridge authorization in Settings → Models → MCP Tool Bridge (or the agy permission rules), then retry.";

/**
 * 错误文本 → 协议层错误类型。顺序：auth → quota → 模型配置 → 权限软拒族（内置工具 412 /
 * MCP 预授权 412）→ 上下文溢出 → 502 兜底。
 */
export function classifyCliError(message: string, excerpt: string): Error {
  const haystack = `${message}\n${excerpt}`;
  if (isAuthError(haystack)) return new ProtocolHttpError(CLI_AUTH_GUIDANCE_MESSAGE, 401, excerpt);
  if (isQuotaError(haystack)) return new ProtocolHttpError(message, 429, excerpt);
  if (isInvalidModelError(haystack)) return new ProtocolSchemaError(message);
  if (isBuiltinToolAutoDeny(haystack)) {
    return new ProtocolHttpError(CLI_TOOL_AUTO_DENY_GUIDANCE_MESSAGE, 412, excerpt);
  }
  if (hasMcpPermissionSoftDeny(haystack)) {
    return new ProtocolHttpError(CLI_MCP_SOFT_DENY_GUIDANCE_MESSAGE, 412, excerpt);
  }
  const candidate = new ProtocolHttpError(message, 502, excerpt);
  if (isContextOverflowError(candidate)) {
    return new ProtocolContextOverflowError(message, 502, excerpt);
  }
  return candidate;
}

// ── usage 映射（design §3.5；CR-18：缺席计数器保持键 ABSENT——0 与「未上报」不可分）──

export function mapCliUsage(usage: CliUsageCounters): GenerationUsage {
  return {
    ...(usage.input !== undefined ? { promptTokens: usage.input } : {}),
    ...(usage.output !== undefined ? { completionTokens: usage.output } : {}),
    ...(usage.total !== undefined ? { totalTokens: usage.total } : {}),
    ...(usage.thinking !== undefined ? { thinkingTokens: usage.thinking } : {}),
    ...(usage.cacheRead !== undefined ? { cacheReadTokens: usage.cacheRead } : {}),
  };
}

// ── 真实 spawn 适配（唯一触真进程处；测试经 DI 注入 fake）──

/**
 * E3 树杀分派（子4 design §5.4——AC3 实现重心）：kill 必须覆盖 MCP server 孙进程——
 * Windows 无进程组语义 → `taskkill /T /F`（树杀）；posix → `kill(-pid)`（进程组——spawn
 * 已按平台 detached 建组）。pid 未知（spawn 同步失败形态）或树杀抛错 → 回落 plainKill。
 */
export function treeKillDispatch(input: {
  platform: NodeJS.Platform;
  pid: number | undefined;
  taskkill: (pid: number) => void;
  groupKill: (pid: number) => void;
  plainKill: () => void;
}): void {
  if (typeof input.pid !== 'number' || !Number.isSafeInteger(input.pid) || input.pid <= 0) {
    input.plainKill();
    return;
  }
  if (input.platform === 'win32') {
    try {
      input.taskkill(input.pid);
    } catch {
      input.plainKill();
    }
    return;
  }
  try {
    input.groupKill(input.pid);
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ESRCH') {
      return;
    }
    input.plainKill();
  }
}

/** node:child_process 适配到 CliChild 缝（readline NDJSON + 背压写 + 错误/退出归一）。 */
export function spawnRealCli(
  executable: string,
  args: string[],
  opts: { cwd: string; env?: Record<string, string>; replaceEnv?: boolean },
): CliChild {
  const proc = nodeSpawn(executable, args, {
    shell: false,
    cwd: opts.cwd,
    env: opts.replaceEnv
      ? opts.env
      : opts.env !== undefined
        ? { ...process.env, ...opts.env }
        : process.env,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: isDetachedProcessGroupSupported(process.platform),
  });
  const lineHandlers = new Set<(line: string) => void>();
  const stderrHandlers = new Set<(chunk: string) => void>();
  const exitHandlers = new Set<(code: number | null) => void>();
  let exited = false;
  let exitCode: number | null = null;
  let posixTerminationInFlight = false;

  const notifyExit = (code: number | null): void => {
    if (exited) return;
    exited = true;
    exitCode = code;
    for (const handler of exitHandlers) handler(code);
  };
  proc.on('error', (err) => {
    const chunk = `spawn ${executable} failed: ${err.message}`;
    for (const handler of stderrHandlers) handler(chunk);
    notifyExit(null);
  });
  proc.on('close', (code) => notifyExit(code));
  proc.stdin?.on('error', () => {});

  let stdoutBuf = '';
  proc.stdout?.setEncoding('utf8');
  proc.stdout?.on('data', (chunk: string) => {
    stdoutBuf += chunk;
    let nl: number;
    while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      for (const handler of lineHandlers) handler(line);
    }
  });
  proc.stdout?.on('end', () => {
    if (stdoutBuf.length > 0) {
      const line = stdoutBuf;
      stdoutBuf = '';
      for (const handler of lineHandlers) handler(line);
    }
  });
  proc.stderr?.setEncoding('utf8');
  proc.stderr?.on('data', (chunk: string) => {
    for (const handler of stderrHandlers) handler(chunk);
  });

  return {
    kill: () => {
      if (exited || proc.exitCode != null || proc.signalCode != null) {
        return;
      }
      treeKillDispatch({
        platform: process.platform,
        pid: proc.pid,
        taskkill: (pid) => {
          void terminateProcessTree(pid, {
            platform: process.platform,
            isExited: () => exited || proc.exitCode != null || proc.signalCode != null,
          }).catch(() => {
            if (!exited && proc.exitCode == null && proc.signalCode == null) {
              proc.kill();
            }
          });
        },
        groupKill: (pid) => {
          if (posixTerminationInFlight) return;
          posixTerminationInFlight = true;
          const killFn = process.kill.bind(process);
          void terminateProcessTree(pid, {
            platform: process.platform,
            graceSignal: 'SIGTERM',
            graceMs: 1500,
            forceKillWaitMs: 500,
            detachedGroup: true,
            unrefTimers: true,
            killFn,
            isExited: () => exited || proc.exitCode != null || proc.signalCode != null,
          }).catch(() => {
            if (!exited && proc.exitCode == null && proc.signalCode == null) {
              proc.kill();
            }
          });
        },
        plainKill: () => {
          proc.kill();
        },
      });
    },
    endStdin: () => {
      proc.stdin.end();
    },
    writeLine: (line) =>
      new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => reject(err);
        proc.stdin.once('error', onError);
        const proceed = (): void => {
          proc.stdin.removeListener('error', onError);
          resolve();
        };
        const ok = proc.stdin.write(`${line}\n`);
        if (ok) proceed();
        else proc.stdin.once('drain', proceed);
      }),
    onStdoutLine: (cb) => {
      lineHandlers.add(cb);
    },
    onStderrData: (cb) => {
      stderrHandlers.add(cb);
    },
    onExit: (cb) => {
      if (exited) cb(exitCode);
      else exitHandlers.add(cb);
    },
    hasExited: () => exited,
  };
}

export function defaultAgyPoolDeps(): AgyPoolDeps {
  return {
    spawn: spawnRealCli,
    mkdtemp: (prefix) => mkdtemp(path.join(os.tmpdir(), prefix)),
    removeDir: async (dir) => {
      await rm(dir, { recursive: true, force: true });
    },
    now: () => Date.now(),
    setTimer: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      (timer as { unref?: () => void }).unref?.();
      return { clear: () => clearTimeout(timer) };
    },
    warn: (message) => {
      console.warn(message);
    },
    info: (message) => {
      if (readNamespaceEnvironment('PROTOCOL_DEBUG')) console.info(message);
    },
  };
}

// ── 工作区文本 Agent 类型与测试覆写缝（无模块加载期会话池或定时器）──

export class TextAgentWorkspaceWriteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = 'TextAgentWorkspaceWriteError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

export interface TextAgentResolution {
  agentName: string;
  prepareCwd: (cwd: string) => Promise<void>;
}

export type ResolveTextAgentFn = () => TextAgentResolution | undefined;

export type AntigravityCliGenerateFn = (
  model: ResolvedModel,
  request: TextGenerationRequest,
  ctx?: ProtocolCallContext,
  onDelta?: (d: GenerationDelta) => void,
) => Promise<TextGenerationResponse>;

let generateOverride: AntigravityCliGenerateFn | undefined;

/** 测试缝：覆写/还原 generate.ts CLI 分派实际调用的驱动器。 */
export function setAntigravityCliGenerateForTest(fn: AntigravityCliGenerateFn | undefined): void {
  generateOverride = fn;
}

/**
 * generate.ts 两分派点入口（已退役模块级空转会话池单例：生产纯文本现统一走外部原生宿主；
 * 未注入测试覆写时直抛 ProtocolNotImplementedError）。
 */
export async function antigravityCliGenerateText(
  model: ResolvedModel,
  request: TextGenerationRequest,
  ctx?: ProtocolCallContext,
  onDelta?: (d: GenerationDelta) => void,
): Promise<TextGenerationResponse> {
  if (generateOverride !== undefined) {
    return generateOverride(model, request, ctx, onDelta);
  }
  throw new ProtocolNotImplementedError('external-native-carrier-required');
}
