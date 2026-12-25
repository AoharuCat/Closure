import { existsSync } from 'node:fs';
import path from 'node:path';
import { isNativeEphemeralSession } from '../../agent/session';
import { overwriteMessagesFile } from '../../agent/persistence';
import { logger } from '../../logger';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';

export function persistSessionTranscriptIfPresent(
  session: Parameters<typeof isNativeEphemeralSession>[0],
  warnMessage: string,
): void {
  if (isNativeEphemeralSession(session) || !session.projectPath) return;
  const fp = path.join(
    session.projectPath,
    WORKSPACE_DIRECTORY_NAME,
    'sessions',
    `${session.id}.jsonl`,
  );
  if (!existsSync(fp)) return;
  try {
    overwriteMessagesFile(session.projectPath, session.id, session.messages);
  } catch (err) {
    logger.warn(
      { sessionId: session.id, err: err instanceof Error ? err.message : String(err) },
      warnMessage,
    );
  }
}

const READ_CONTEXT_GATE_REASON_RE =
  /^(?:read-context-unavailable(?::|$)|read-context-pov-restricted$|read-context-original-required$|read-context-source-changed$)/i;
const EXECUTION_GRANT_GATE_REASON_RE =
  /^(?:workbench-execution-required$|author-approval-required$)/i;
const READ_CONTEXT_GATE_OUTPUT_RE =
  /read-context-unavailable|本次阅读范围尚未确定|当前阅读范围不可用|请通过作者问题选择目标章|请通过\s*ask_author/i;
const EXECUTION_GRANT_GATE_OUTPUT_RE =
  /workbench-execution-required|author-approval-required|请先向作者申请执行授权|请先调用\s*workbench_request_execution/i;

export const READ_CONTEXT_GATE_GUIDANCE =
  '（前置阅读范围门控：请先调用 ask_author 传 readContextChoices 向作者确认阅读范围，切勿继续盲目并行调用其他读工具。）';
export const EXECUTION_GRANT_GATE_GUIDANCE =
  '（前置执行授权门控：当前处于讨论/只读态，请先调用 workbench_request_execution 向作者申请执行授权，获得授权后再执行写入操作，切勿重复调用写工具。）';
/** 单轮/单桥允许豁免防死循环熔断计数的最大门控轮次数（防模型忽视引导后空转至 50 轮）。 */
export const MAX_EXEMPT_GATE_HOLD_ROUNDS = 2;

export type AuthorScopeGateHoldKind = 'read-context' | 'execution-grant';

/** 分类判断工具返回是否属于 read-context / execution-grant 前置门控（冷启动无章严禁触发 read-context 门控）。 */
export function classifyAuthorScopeGateHold(
  output: string | undefined,
  metadata?: Record<string, unknown>,
  explicitFailure = false,
): AuthorScopeGateHoldKind | null {
  const isColdStartNoChapters = metadata?.coldStartNoChapters === true;
  if (metadata && typeof metadata === 'object') {
    if (
      !isColdStartNoChapters &&
      (metadata.type === 'read-context-unavailable' ||
        metadata.readContextStatus === 'unavailable' ||
        metadata.readContextStatus === 'restricted' ||
        metadata.actionRequired === 'ask_author_read_context')
    ) {
      return 'read-context';
    }
    if (metadata.actionRequired === 'workbench_request_execution') {
      return 'execution-grant';
    }
    if (typeof metadata.reason === 'string') {
      const reason = metadata.reason.trim();
      if (!isColdStartNoChapters && READ_CONTEXT_GATE_REASON_RE.test(reason)) return 'read-context';
      if (EXECUTION_GRANT_GATE_REASON_RE.test(reason)) return 'execution-grant';
    }
  }
  const isFailure =
    explicitFailure ||
    metadata?.ok === false ||
    (typeof output === 'string' && /^Error:/i.test(output.trimStart()));
  if (isFailure && typeof output === 'string') {
    if (!isColdStartNoChapters && READ_CONTEXT_GATE_OUTPUT_RE.test(output)) return 'read-context';
    if (EXECUTION_GRANT_GATE_OUTPUT_RE.test(output)) return 'execution-grant';
  }
  return null;
}

export const isAuthorScopeGateHold = (
  output: string | undefined,
  metadata?: Record<string, unknown>,
  explicitFailure = false,
): boolean => classifyAuthorScopeGateHold(output, metadata, explicitFailure) !== null;
