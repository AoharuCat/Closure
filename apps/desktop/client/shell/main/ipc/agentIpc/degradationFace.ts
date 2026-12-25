import { BrowserWindow } from 'electron';
import { assertSenderBoundToProject } from '@closure/shell-core/core/showcaseExecutionPolicy';
import type { ToolEvent } from '@closure/shell-core/core/toolNotify';
import { getLogger } from '@closure/shell-core/logger';

const logger = getLogger();

export function assertAgentSenderBound(
  event: unknown,
  projectDir: string | undefined,
  channel: string,
): void {
  if (typeof projectDir === 'string' && projectDir.trim()) {
    assertSenderBoundToProject(event as { sender?: { id?: number } } | null | undefined, {
      projectDir,
      channel,
    });
  }
}

export function sendStreamEventIfAlive(
  getWin: () => BrowserWindow | null,
  payload: Record<string, unknown>,
): void {
  const win = getWin();
  if (
    !win ||
    (typeof win.isDestroyed === 'function' && win.isDestroyed()) ||
    !win.webContents ||
    (typeof win.webContents.isDestroyed === 'function' && win.webContents.isDestroyed())
  ) {
    return;
  }
  win.webContents.send('agent:stream-event', payload);
}

const TEXT_AGENT_DEGRADED_WARN_PREFIX = '[antigravity-cli] text agent ';
const TEXT_AGENT_DEGRADED_WARN_MARKER = 'built-in tool step';
const TEXT_AGENT_WORKSPACE_WRITE_WARN_MARKER = 'workspace write failed';
let textAgentToolStepNotified = false;
let textAgentWorkspaceWriteNotified = false;
let textAgentDegradationFaceInstalled = false;

function hasWindowTargetForTextAgentToast(): boolean {
  try {
    return BrowserWindow.getAllWindows().length > 0;
  } catch {
    return true;
  }
}

/**
 * Installs the CLI text-agent degradation event face (idempotent).
 * Returns a restore function for tests.
 */
export function installTextAgentDegradationEventFace(
  notify: (event: ToolEvent) => void,
): () => void {
  if (textAgentDegradationFaceInstalled) {
    return () => {};
  }
  const originalWarn = console.warn.bind(console);
  const patchedWarn = (...args: unknown[]) => {
    try {
      const first = args[0];
      if (
        hasWindowTargetForTextAgentToast() &&
        typeof first === 'string' &&
        first.startsWith(TEXT_AGENT_DEGRADED_WARN_PREFIX)
      ) {
        if (!textAgentToolStepNotified && first.includes(TEXT_AGENT_DEGRADED_WARN_MARKER)) {
          textAgentToolStepNotified = true;
          try {
            notify({ type: 'cli:text-agent-fallback' });
          } catch {
            // Never suppress the original warning.
          }
        }
        if (
          !textAgentWorkspaceWriteNotified &&
          first.includes(TEXT_AGENT_WORKSPACE_WRITE_WARN_MARKER)
        ) {
          textAgentWorkspaceWriteNotified = true;
          try {
            notify({ type: 'cli:text-agent-workspace-write-failed' });
          } catch {
            // Never suppress the original warning.
          }
        }
      }
    } finally {
      originalWarn(...args);
    }
  };
  console.warn = patchedWarn;
  textAgentDegradationFaceInstalled = true;
  return () => {
    console.warn = originalWarn;
    textAgentDegradationFaceInstalled = false;
  };
}

/** Test probe confirming the degradation event face is installed. */
export function __isTextAgentDegradationFaceInstalledForTest(): boolean {
  return textAgentDegradationFaceInstalled;
}

/** Test seam resetting per-family once-flags. */
export function _resetTextAgentDegradationFaceForTest(): void {
  textAgentToolStepNotified = false;
  textAgentWorkspaceWriteNotified = false;
}

const BRIDGE_NOTICE_INFO_KINDS: ReadonlySet<string> = new Set([
  'sendback',
  'sendback-missed',
  'builtin-tool-started',
]);

const BRIDGE_NOTICE_KIND_LABELS: Readonly<Record<string, string>> = {
  sendback: 'present_result 打回（纠正行已注入续跑）',
  'sendback-missed': 'present_result 二次未调，接受首轮结果',
  'soft-denied': 'MCP 工具权限软拒（预授权缺失）',
  'builtin-tool-started': '模型发起内置工具调用',
  'builtin-tool-denied': '内置工具调用被权限系统拦下',
  'skill-narrow-denied': 'skill 收窄期面外工具调用被闸拦下',
  'stall-nudged': '合规停摆检测命中，已注入继续轻推',
};

/** Emits a structured host log line for an agy-bridge notice event. */
export function logBridgeNotice(sessionId: string, data: unknown): void {
  const notice =
    typeof data === 'object' && data !== null && 'notice' in data
      ? (data as { notice?: unknown }).notice
      : undefined;
  const kind = typeof notice === 'string' ? notice : '';
  const rawTool =
    typeof data === 'object' && data !== null && 'toolName' in data
      ? (data as { toolName?: unknown }).toolName
      : undefined;
  const toolName = typeof rawTool === 'string' ? rawTool : undefined;
  const fields = {
    component: 'agy-bridge',
    sessionId,
    kind,
    ...(toolName !== undefined ? { tool: toolName } : {}),
  };
  const label =
    BRIDGE_NOTICE_KIND_LABELS[kind] ??
    (kind === '' ? 'kind 缺失的畸形通知' : `未知通知（${kind}）`);
  const msg = `[agy-bridge] 桥车道通知：${label}${toolName !== undefined ? `（工具 ${toolName}）` : ''}`;
  if (BRIDGE_NOTICE_INFO_KINDS.has(kind)) {
    logger.info(fields, msg);
  } else {
    logger.warn(fields, msg);
  }
}
