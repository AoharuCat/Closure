/**
 * ToolExecutionGateway（MR-1）——所有工具执行 lane 的统一入口模块。
 *
 * - pipeline.executeModelToolCall：模型起源（runLoop / 未来桥消费同谓词面）
 * - lanes.executeVmToolCall / executeChainToolCall：程序化起源（VM tool step / 链车道）
 * - dispatch.executeGrantedTool：执行内核（durable 落账钩 + A1/A8 宿主 occurrence 铸造）
 * - manifests：builtin 已知集 + 外部 manifest 登记 + 检疫门 + outputSchema 子集审计/校验
 * - seam：shell 服务注入（gateway/durable 模式 run-frozen 固化 + B4 代数冻结）
 *
 * 详见 .trellis/tasks/10-02-mr-policy-durable-runtime/research/tool-execution-gateway.md。
 */
export { parseToolCallArguments } from './arguments';
export { canonicalArgsHash, canonicalJsonString } from './canonical';
export {
  BUILTIN_ADAPTER_REVISION,
  computeBuiltinRevisionFingerprint,
  executeGrantedTool,
  GatewayInvocationConflictError,
  prepareGatewayInvocation,
  resolvePersistingEffects,
  resolveToolRevision,
  runExternalConfirmationGate,
  type GatewayInvocationPrep,
} from './dispatch';
export { executeChainToolCall, executeVmToolCall, __clearLaneSequencesForTest } from './lanes';
export {
  __clearExternalManifestsForTest,
  auditOutputSchemaSupport,
  classifyExternalTool,
  externalToolScopeError,
  getExternalToolManifest,
  isKnownBuiltinTool,
  listExternalToolManifests,
  manifestConfirmationError,
  manifestQuarantineError,
  registerExternalToolManifest,
  validateStructuredContent,
  type ExternalManifestRegistration,
  type OutputSchemaSupport,
} from './manifests';
export { executeModelToolCall } from './pipeline';
export {
  __clearGatewayServicesForTest,
  getGatewayRegistrationGeneration,
  getGatewayServices,
  installGatewayServices,
  markGatewayRunAdmitted,
  resolveDurableRunsModeFromEnv,
  resolveGatewayModeFromEnv,
} from './seam';
export type {
  ExternalConfirmationBinding,
  ExternalConfirmationDecision,
  ExternalConfirmationRequest,
  GatewayEffectRecord,
  GatewayEffectSettlement,
  GatewayEnvResolution,
  GatewayInvocationBeginRequest,
  GatewayInvocationBeginResult,
  GatewayInvocationView,
  GatewayShellServices,
} from './seam';
export type {
  DispatchedToolMessage,
  ExecuteModelToolCallInput,
  GatewayActiveSkillSnapshot,
  MethodologyGateSnapshot,
  ToolCallOrigin,
} from './types';
