export * from './types';
export * from './errors';
export * from './decision';
export { normalizeImageResponse } from './imageNormalize';
export { listModels } from './listModels';
export {
  generateImage,
  generateEmbeddings,
  NON_IDEMPOTENT_MEDIA_MAX_ATTEMPTS,
} from './nonTextGeneration';
export {
  requestNovelAiImageBytes,
  requestNovelAiVibeBytes,
  requestNovelAiAugmentImageBytes,
  requestNovelAiUpscaleBytes,
  mapAspectDimensionsForProvider,
} from './novelAiImage';
export type {
  NovelAiImageRequest,
  NovelAiVibeRequest,
  NovelAiAugmentImageRequest,
  NovelAiUpscaleRequest,
  MappedProviderImageDimensions,
} from './novelAiImage';
export { applyThinkingControls, streamWindowMs } from './textControls';
export {
  generateAntigravityCliText,
  generateAntigravityCliTextStream,
} from './antigravityCli/generate';
export {
  applyCliLine,
  createCliTurnAccumulator,
  stripAntigravityPlaceholderTags,
} from './antigravityCli/events';
export { rerank } from './rerank';
// 09-12 usage-panel：生成调用计量 sink——两公共入口 wrapper 组装 GenerationCallRecord
// 后经 dispatchGenerationCallRecord 分发（缺省 no-op）；shell main whenReady 装配
// setGenerationUsageSink(insertUsageLog 适配) 落库 machine 级 closure_llm_log。
export {
  setGenerationUsageSink,
  dispatchGenerationCallRecord,
  setGenerationUsageProjectIdResolver,
  resolveGenerationUsageProjectId,
} from './usageSink';
export type {
  AttemptMeteringRecord,
  GenerationCallRecord,
  GenerationUsageSink,
} from './usageSink';
export {
  normalizeBaseUrl,
  getInsecureDispatcher,
  setProtocolFetch,
  setProtocolHttpProxyResolver,
  resolveProxyDispatcherForUrl,
  resolveEffectiveDispatcherForUrl,
  resolveActiveFetch,
} from './http';
export type { ProtocolHttpProxyDecision, ProtocolHttpProxyResolver } from './http';
export { mergeHeadersCaseInsensitive } from './headers';
export { usageToLedgerTokenFields, truncateForLedger } from './usageSink';
export {
  antigravityCliGenerateText,
  setAntigravityCliGenerateForTest,
  classifyCliError,
  mapCliUsage,
  isAuthError,
  isBuiltinToolAutoDeny,
  isCliEmptySuccessError,
  readCliAttemptUsage,
  treeKillDispatch,
  spawnRealCli,
  defaultAgyPoolDeps,
  TextAgentWorkspaceWriteError,
} from './antigravityCli/driver';
export type {
  AntigravityCliGenerateFn,
  ResolveTextAgentFn,
  TextAgentResolution,
} from './antigravityCli/driver';
// 09-12 子4 agy MCP 工具桥：桥 turn 编排（W4 executor 经注入 seam 消费；shell
// installShellAgyBridgeCore 装配内核——wiring 测试钉死漏装配）。桥 turn 不经 generate
// 两分派点（design §6 边界），独立导出块。
export {
  runAgyBridgeTurn,
  installAgyBridgeCore,
  uninstallAgyBridgeCoreForTest,
  disposeAgyBridgeRuntime,
  __getAgyBridgeCoreForTest,
  bridgePoolSessionKey,
  bridgeHomeDirFor,
  BRIDGE_MCP_SERVER_NAME,
  BRIDGE_OUTPUT_DIRECTIVE,
  BRIDGE_SENDBACK_MESSAGE,
  isMcpSoftDenyStderr,
  isMcpSoftDenyToolError,
  hasMcpDeniedAction,
} from './antigravityCli/bridgeTurn';
// 09-19 工具面修复批 R6（F13 + F9 单点收口）：权限软拒族**主体判据**——桥侧三针与纯文本
// 车道 isBuiltinToolAutoDeny 共用（两车道按主体分派不漂移）；旧 mcp 特化针常量随泛化退役。
export {
  PERMISSION_SOFT_DENY_MESSAGE_PREFIX,
  MCP_PERMISSION_SUBJECT,
  parsePermissionSoftDenyMessageSubject,
  parsePermissionSoftDenyStderrSubject,
  findPermissionSoftDenySubject,
  hasMcpPermissionSoftDeny,
  isMcpPermissionSubject,
} from './antigravityCli/permissionSoftDeny';
export type { PermissionSoftDenySubject } from './antigravityCli/permissionSoftDeny';
export type {
  AgyBridgeCore,
  BridgeToolFaceEntry,
  BridgeTurnInput,
  BridgeTurnResult,
  BridgeToolStepRecord,
  BridgeHomePayload,
  BridgeSessionOpenInput,
  BridgePermissionMode,
  AgyBridgePhaseEvent,
} from './antigravityCli/bridgeTurn';
// 09-19 CLI 内置工具白名单（W1 内容源 + W2 桥落盘消费）：agy 声明式 agent 单一来源——
// 布局常量 / 注册表名单（R7 升级回归用）/ 双 agent 定义 / 渲染 + hash 尾标记（自有认定
// 与版本检测）。内容常量归协议层、fs 归 shell（module-boundaries）：shell 消费
// renderAgentMarkdown + 布局常量做假宿（W2）/ 真实全局（W3）落盘——协议层不管 fs。
export * from './antigravityCli/agents';

export {
  prepareAgyInputImages,
  createAgyInputImageLease,
  AGY_INPUT_IMAGE_TOOL_NAME,
} from './antigravityCli/inputMedia';
export type { AgyInputImageDescriptor, AgyImageContent } from './antigravityCli/inputMedia';

// ── W2A Unified Model Transport Foundation (Closure 0.5.0) ──
export {
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  DEFAULT_TRANSIENT_MAX_RETRIES,
  DEFAULT_TRANSIENT_MAX_ATTEMPTS,
  DEFAULT_TRANSIENT_IDEMPOTENT_RETRY_POLICY,
  CLOUDFLARE_RETRYABLE_STATUS_CODES,
  POLICY_RETRYABLE_HTTP_STATUS_CODES,
  POLICY_RETRYABLE_NETWORK_ERROR_CODES,
  NON_IDEMPOTENT_SINGLE_DISPATCH_POLICY,
  isPolicyRetryableError,
  sleepWithAbort,
  withPolicyRetry,
  withPolicyStreamRetry,
} from './withPolicyRetry';
export type {
  RetryAttemptInfo,
  RetryAttemptContext,
  RetrySleepFn,
  NonIdempotentRetryPolicy,
  IdempotentRetryPolicy,
  RetryPolicy,
} from './withPolicyRetry';
export {
  StreamReasoningExhaustedError,
  SilentStreamDropError,
  MaskedHttp200StreamError,
  parseEmbeddedStreamErrorPayload,
  classifyStreamOutcome,
  createStreamAnomalyError,
  isToolResultError,
} from './streamErrorClassifier';
export type {
  StreamErrorState,
  StreamErrorClassification,
  EmbeddedStreamError,
  StreamOutcomeInput,
} from './streamErrorClassifier';
export {
  DEFAULT_REASONING_TAG_NAMES,
  stripReasoningBlocks,
  stripReasoningBlocksWithDetails,
} from './reasoningStripper';
export type {
  StripReasoningOptions,
  StripReasoningResult,
} from './reasoningStripper';
export {
  WEAK_ENGINE_STRIPPED_SCHEMA_KEYWORDS,
  isWeakSchemaEngine,
  sanitizePortableToolSchema,
  sanitizePortableToolsForEngine,
} from './portableToolSchema';
export type {
  SanitizePortableToolSchemaOptions,
  WeakSchemaEngineTarget,
  PortableToolShape,
} from './portableToolSchema';
export { createHandoffGate } from './handoffGate';
export type {
  HandoffRejectReason,
  HandoffDecision,
  HandoffTicket,
  HandoffGateSnapshot,
  HandoffGate,
} from './handoffGate';
export {
  UNIFIED_PROTOCOLS,
  UNIFIED_KEEP_ALIVE_POOL_CONFIG,
  adaptUndiciDispatcherForRuntimeFetch,
  createLifoKeepAliveAgent,
  createNodeLifoKeepAliveAgents,
  getUnifiedKeepAliveDispatcher,
  createOneShotTurnRequest,
  DeveloperRoleCompatibilityCache,
  defaultDeveloperRoleCache,
  hasDeveloperRoleMessage,
  rewriteDeveloperMessagesToSystem,
  isUnsupportedDeveloperRoleError,
  registerPiAiTransportDrivers,
  clearPiAiTransportDriversForTest,
  UnifiedModelTransport,
  createUnifiedModelTransport,
} from './unifiedTransport';
export type {
  UnifiedProtocol,
  KeepAlivePoolOptions,
  UnifiedMessageRole,
  UnifiedToolCall,
  UnifiedMessage,
  UnifiedToolDefinition,
  TurnEvent,
  UnifiedTurnRequest,
  CollectedTurnResult,
  PiAiAssistantStreamEvent,
  PiAiProtocolDriver,
  PiAiDriverRegistry,
  UnifiedModelTransportOptions,
} from './unifiedTransport';
