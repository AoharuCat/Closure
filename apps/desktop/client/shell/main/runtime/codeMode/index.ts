// ── MR-5 M5_CODEMODE：模块公共面（dev/native 集成合同）──
//
// 消费边界：shell 内部装配（runtime factory seam 由 MR-3 集成 owner 按
// boundary proposal 接线；agent/UI 走 shared-contracts DTO，不 import 本模块）。
// 产品装配、actual Electron 安装包/asar、随包许可声明 = D5/D6/MR7，NOT_EXECUTED。

export type {
  CodeModeBudgetKind,
  CodeModeBudgets,
} from './caps';
export {
  CodeModeBudgetExceededError,
  DEFAULT_CODEMODE_BUDGETS,
  resolveCodeModeBudgets,
  assertStoreKey,
  jsonByteLength,
} from './caps';

export {
  codeModeBindingDigest,
  codeModeOccurrenceKey,
  codeModeRunKey,
} from './identity';

export { CLOSURE_CODEMODE_SCHEMA_VERSION, applyClosureCodeModeSchema } from './schema';
export type {
  CodeModeRunStatus,
  CodeModeRunStartRecord,
  CodeModeRunFinalRecord,
  CodeModeLeafAuditStart,
  CodeModeLeafAuditStatus,
  CodeModeLeafAuditSettle,
  CodeModeStoreEntry,
  ClosureCodeModeLayer,
  ClosureCodeModeLayerOptions,
  CodeModeRunRow,
  CodeModeLeafAuditRow,
} from './layer';
export { CodeModeLayerError, openClosureCodeModeLayer } from './layer';

export type {
  CodeModeLeafExecuteContext,
  CodeModeLeafPlan,
  CodeModeLeafReply,
  CodeModeLeafRouterOptions,
  CodeModeExternalLeafReservation,
} from './gateway';
export { CodeModeLeafRouter } from './gateway';

export type { CodeModeStoreLeaves } from './store';
export { createCodeModeStoreLeaves } from './store';

export type { CodeModeLocalTool, CodeModeGlobalTool, CodeModeMcpLeaf } from './tools';
export {
  computeToolCatalogDigest,
  projectWorkerTools,
  storeLoadCatalogLines,
} from './tools';

export type {
  CodeModeHostOutcome,
  CodeModeHostOutcomeKind,
  CodeModeHostHandlers,
  CodeModeCallRequest,
  CodeModeWorkerHostOptions,
} from './host';
export { runCodeModeWorker } from './host';

export type { CodeModeResources, CodeModeResourceContext } from './resources';
export type { CodeModeRunOptions, CodeModeRunResult } from './runner';
export { runCodeModeScript, readCodeModeRun } from './runner';

export type { CodeModeExtensionOptions } from './extension';
export {
  buildCodeModeExtension,
  registerCodeModeManifests,
  CODEMODE_EXTENSION_NAME,
  CODEMODE_TOOL_NAME,
  CODEMODE_OUTER_MANIFEST_REVISION,
} from './extension';

export type {
  CodeModeWorkerData,
  CodeModeWorkerToolSpec,
  CodeModeWorkerGlobalSpec,
  CodeModeOutputItem,
  CodeModeWorkerToHostMessage,
  CodeModeHostToWorkerResult,
} from './protocol';
export {
  isCodeModeWorkerToHostMessage,
  toCodeModeIdentifier,
} from './protocol';

export {
  CodeModeResourceError,
  setCodeModeResources,
  configureCodeModeResources,
  resolveCodeModePackageResources,
  resolveCodeModeWorkerUrl,
  resolveCodeModeWasmPath,
  loadCodeModeWasm,
  resetCodeModeResourcesForTest,
} from './resources';
