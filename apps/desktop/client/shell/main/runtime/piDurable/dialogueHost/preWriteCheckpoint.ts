import type { PiNativeToolExecute } from '@closure/shared-contracts';
import { classifyTool } from '@closure/desktop-agent';
import { flushProjectBackupNow } from '../../../ipc/backupScheduler';

const EXTRA_MUTATING_TOOLS = new Set<string>(['write_chapter']);

export function isLikelyReadonlyToolName(toolName: string): boolean {
  if (EXTRA_MUTATING_TOOLS.has(toolName)) return false;
  return classifyTool(toolName) === 'read';
}

function isReadonlyToolCall(toolName: string, args: unknown): boolean {
  if (isLikelyReadonlyToolName(toolName)) return true;
  const params = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
  if (!params) return false;
  if (toolName === 'world_table_mutate' && params.dryRun === true) return true;
  if (toolName === 'build_world_snapshot' && params.readOnly === true) return true;
  if (toolName === 'run_audit_rescue' && params.applyToChapter !== true) return true;
  if (toolName === 'configure_writing_style_and_rules' && params.action === 'list_presets')
    return true;
  if (toolName === 'safe_entity_rename' && params.action === 'preview') return true;
  return false;
}

/**
 * Wraps a turn's tool executor so the first mutating tool call under a live `execution`/`auto`
 * authorization triggers a deduplicated, silent fail-safe pre-write Git checkpoint before touching disk.
 */
export function wrapPreWriteBackupExecutor(params: {
  readonly projectPath: string;
  readonly permissionMode?: string;
  readonly resolvePermissionMode?: () => string | undefined | Promise<string | undefined>;
  readonly executeTool: PiNativeToolExecute;
}): PiNativeToolExecute {
  const { projectPath, permissionMode, resolvePermissionMode, executeTool } = params;
  let checkpointPromise: Promise<void> | undefined;
  return async (call) => {
    if (!isReadonlyToolCall(call.toolName, call.args)) {
      const liveMode = resolvePermissionMode ? await resolvePermissionMode() : permissionMode;
      if (liveMode === 'execution' || liveMode === 'auto') {
        checkpointPromise ??= flushProjectBackupNow(
          projectPath,
          `写前检查点 · ${call.toolName}`,
        ).catch(() => undefined);
        await checkpointPromise;
      }
    }
    return executeTool(call);
  };
}
