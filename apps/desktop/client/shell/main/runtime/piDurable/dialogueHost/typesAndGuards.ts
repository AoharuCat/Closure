import type { SdkNwmNativeIndexInput, SdkNwmNativeIndexAction } from '../sdkNwmIndexAction';
import type { NativeDecisionQualification } from '../nativeDecisionExecutor';
import type { NativeEnhancedClassificationPolicy } from '../nativeEnhancedClassification';
import type { NativeEnhancedDecisionOriginal } from '../nativeEnhancedDecisionAdmission';
import type { NativeEnhancedGoalState } from '../nativeEnhancedGoalStore';
import type { NativeEnhancedAttemptBinding } from '../nativeEnhancedAttempts';
import type { SdkNwmNativeQueryInput } from '../sdkNwmNative';
import type { SdkNwmOperationAuthority } from '../../../graphRag/runtime';
import type {
  CharacterGraphNativeInstallation,
  installCharacterGraphNativeHost,
} from '../../../characterGraph/nativeOwner';
import type { AtlasNativeInstallation, installAtlasNativeHost } from '../../../atlas/nativeActions';
import type { AtlasAgentToolContext, AtlasNativeAgentResult } from '../../../atlas/agentActions';
import type { ToolExecuteResponse } from '../../../ipc/toolHandlers/types';
import type {
  AtlasOuterIdentity,
  AtlasForwardCapability,
} from '../../../atlas/agentOperationProof';
import type { AtlasAgentOperationResult } from '../../../atlas/agentOperationRecords';
import type { AcceptedPublicationReader } from '../../../narrativeTime/acceptedPatchTimes';
import type {
  ImageOperationCaller,
  ImageOperationProjectService,
} from '../../../imageStudio/imageOperation';
import type { ImageOperationApi } from '@closure/shared-contracts';
import { assertWorkbenchExecutionSuccessor } from '../workbenchExecutionSuccessor';
import type {
  DerivedAxisUsageNativeCompletions,
  DerivedAxisUsageNativePorts,
} from '../../../db/derivedAxisUsage';
import type { SourceQualification } from '@closure/shared-contracts';
import type { SourceUpdateResumePlan } from '../sourceUpdateResumeFacts';
import type { NativeRestoreWriteOwner } from '../nativeRestoreAuthorWrite';
import type {
  DocSummaryNativeContext,
  DocSummaryNativeRouter,
} from '../../../db/docSummaryNativeRoute';
import { createNativeAuthorActionWriter } from '../nativeAuthorActionWrite';
import {
  type DiscussionClaimOrigin,
  createWorkbenchDiscussionReadSelectors,
} from '../workbenchDiscussionPlans';
import type { WorkbenchRecallIdentity } from '@closure/shared-contracts';
import type { NativeReadContext } from '@closure/shared-contracts';
import { readWorkbenchInputOrigin, captureWorkbenchInputOrigin } from '../workbenchInputOrigin';
import {
  readWorkbenchExternalSuccessorWindow,
  assertWorkbenchExternalSuccessor,
  assertNativeToolLoadoutDelta,
} from '../workbenchExternalSuccessor';
import {
  externalTargetMatchesSelection,
  hasHttpInvocationHardLimits,
} from '../externalInvocationFacts';
import { resolve } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Extension } from '@earendil-works/pi-durable';
import type { ToolCall, Message } from '@earendil-works/pi-ai';
import type { SessionPermissionMode } from '@closure/desktop-agent';
import type {
  ModelRef,
  PiNativeToolSpec,
  PiNativeOperationRef,
  PiNativeSessionHistoryInput,
  PiNativeSessionHistoryResult,
  NativeDialoguePorts,
  PiNativeToolExecute,
  PiNativeTurnEvent,
  PiNativeToolCall,
  Json,
  PiInvocationCarrier,
  PiNativeOneShotInput,
  PiNativeTurnInput,
  GenerateFallbackEntry,
  PiNativeThinkingLevel,
  PiNativeGenerationControls,
  PiNativeLiveToolOccurrence,
  PiNativePreparationWitness,
  NativeAuthorToolSourceRef,
} from '@closure/shared-contracts';
import { projectDocumentSchema } from '@closure/shared-contracts';
import { resolveModel } from '../../modelGateway/modelResolution';
import { normalizeProjectKey } from '../../../core/pathGuard';
import type {
  DocumentParseIndexRead,
  DocumentParseIndexResources,
} from '../../../research/documentParseService';
import type { DocumentParseOriginal } from '../../../research/documentParseJob';
import type {
  NativeOriginalRequestBookendInput,
  NativeOriginalRequestBookend,
  NativeOriginalRequestParent,
} from '../nativeOriginalRequestBookend';
import {
  type NativeToolSourceFact,
  type NativeToolSourceExpectation,
  type NativeToolResultReceipt,
  EXTERNAL_USAGE,
  type NativeHttpBoundaryReceipt,
  type NativeExternalTurn,
} from '../../cliBridge/nativeExternalTurn';
import { qualifyReadonlyWriterFailure } from '../nativeWriterReadonlyFallback';
import type { NativeToolRoundScope } from '../toolErrorRounds';
import type { NativeToolRoundObservation } from '../nativeToolRoundEvidence';
import { LIVE_TOOL_ORIGIN_SCAN_LIMIT } from '../nativeOriginalRequestWitness';
import type { ClosurePiDurableRuntime } from '../factory';
import { isPlainObject } from '../runBudget';
import { type ClosurePiAuthority, PiAdmissionAuthorityError } from '../authority';
import type { NativeConfiguredRole } from '../nativeOperation';
import {
  type ExternalAuthoritySnapshot,
  externalAuthorityRowMatches,
  externalAuthorityMatches,
} from '../externalAuthoritySnapshot';
import { PREPARATION_ORIGIN_MEMO } from '../nativePreparationWitness';
import type { NativeOperationAttemptRow } from '../nativeOperationUsage';
import { canonicalJsonHash } from '../../../core/storeRuntimeCore';
import { captureNativeChapterContinuationWitness } from '../nativeChapterAuthorContinuation';
import type { BetterSqliteTransactionContext } from '../sqliteAdapter';
import type { PiRunBudgetBindingBlock } from '@closure/shared-contracts';
import type { GatewayModelsHandle, GatewayModelHardLimits } from '../modelsGateway';
import type { McpProjectService } from '../../../mcp';
import type { MigratedServerConfig, McpConnectResult } from '../../../mcp';
import type {
  ClosureCodeModeLayer,
  CodeModeLocalTool,
  CodeModeGlobalTool,
  CodeModeMcpLeaf,
  CodeModeBudgets,
} from '../../codeMode';
import type { GatewayServicesOptions, PiGatewayServices } from '../gatewayServices';
import type { ClosureAuthorApplicationLane } from '../../researchAuthor';
import type { LcmHostBudgets, LcmProjectKbPort, LcmRerankPort } from '../../lcm';
import { captureNativeToolManifest as captureToolManifest } from '../nativeOperationTool';
import { resolveTurnControlsToolManifest } from '../piBlobStore';

export type ProjectDocument = ReturnType<typeof projectDocumentSchema.parse>;

/** Marks Shell's built-in authoritative enhanced goal restorers (setting-summary / world-extraction)
 * so startup replay from workflow.ts never throws native-enhanced-restorer-conflict (#829). */
export const BUILTIN_ENHANCED_GOAL_RESTORERS = new WeakSet<object>();

export interface ClosureDialogueHostOptions {
  /** Exact registered backend/runtime/policy qualification. Missing local/vector
   * policy is an explicit refusal, never a guessed probability threshold. */
  readonly enhancedDecisionQualification?: (input: {
    readonly selection: NativeEnhancedDecisionOriginal['selection'];
    readonly request: import('@closure/shared-contracts').DecisionRequest;
  }) => NativeDecisionQualification;
  /** Registered classifier capacity/recipe; absent capacity stays pending without I/O. */
  readonly enhancedClassificationPolicy?: NativeEnhancedClassificationPolicy;
  readonly localDecisionRuntime?: import('../../../model/localLlama/owner').LocalLlamaDecisionRuntime;
  readonly resolveLocalDecisionRuntime?: () =>
    | import('../../../model/localLlama/owner').LocalLlamaDecisionRuntime
    | undefined;
  /** Normal main assembly injects the canonical producer; absence never qualifies source references. */
  readonly workbenchSources?: import('../../../../../../../../packages/shared-contracts/src/contracts/source-lifecycle').SourceLifecycleReadPort;
  readonly resolveWorkbenchIdentity?: () => {
    readonly workId: string;
    readonly registryId: string;
  };
  /** Required project namespace qualification; callers must not fabricate a global identity. */
  readonly resolveWorkIdentity?: () => {
    readonly namespace: 'project';
    readonly workId: string;
    readonly registryId: string;
  };
  readonly resolveExternalModel?: typeof resolveModel;
  readonly qualifyExternalTurn?: (
    model: ModelRef,
    mode: 'text-only' | 'closure-tools',
  ) => void | Promise<void>;
  readonly resolveExternalTurnMode?: (
    model: ModelRef,
    hasTools: boolean,
    requested?: 'text-only' | 'closure-tools',
  ) =>
    | 'text-only'
    | 'closure-tools'
    | undefined
    | Promise<'text-only' | 'closure-tools' | undefined>;
  readonly projectPath: string;
  /** DB 单写 owner 标识（缺省 `desktop-main:<projectPath>`）。 */
  readonly ownerId?: string;
  readonly actor?: string;
  readonly log?: (message: string) => void;
  readonly now?: () => number;
  /** Chord Context（缺省 BACKGROUND_CONTEXT；受控测试注入）。 */
  readonly context?: Context;
  /** gateway 模型面（缺省 createGatewayModels 真 shell gateway；受控测试注入）。 */
  readonly gateway?: GatewayModelsHandle;
  /**
   * MR-3 D3：native 车道模型可跑性探测（CLI 模型唯一执行器是外部 bridge）。host 自身
   * 无 key 目录——生产装配点（agentIpc 包装）注入 resolveModel 探测；缺省恒 true
   * （直连 host 的受控测试不消费该面）。探测 false = 消费方回落 legacy loop 路径。
   */
  readonly supportsNativeModel?: (ref: ModelRef | undefined) => Promise<boolean>;
  /**
   * MR-6 R1 unknownRecovery 追加（有界私有故障钩子；受控测试/诊断注入面，同
   * supportsNativeModel 缝 idiom）：settle 事务提交后、结算事实回传 native（error
   * 事件转发 → generation classify/terminal checkpoint）之前同步回调。仅在真实
   * settlement/native 边界注入崩溃窗口用；生产不配置（undefined）零行为变化。
   */
  readonly onAttemptSettled?: GatewayServicesOptions['onAttemptSettled'];
  /**
   * MR-6 R2 quarantineCommitRecovery 追加（有界私有诊断钩子；受控测试/诊断注入面，
   * 同 onAttemptSettled 缝 idiom）：研究卡隔离 SQL 转移（card→quarantined +
   * run→waiting-reconciliation）已提交、run doc commit 之前触发。仅在复现该双提交
   * 崩溃窗时注入真进程死亡用；生产不配置（undefined）零行为变化，不改变任何业务
   * 状态。
   */
  readonly onResearchQuarantineTransitioned?: (facts: {
    readonly researchRunId: string;
    readonly cardRunId: string;
    readonly firstQuarantine: boolean;
  }) => void | Promise<void>;
  /**
   * MR-6 R4 publication binding 追加（有界私有诊断钩子；受控测试/诊断注入面，同
   * onResearchQuarantineTransitioned 缝 idiom）：报告终稿 artifact 的 R1 接受已
   * 提交、manifest 投影行写入之前同步回调。仅在复现「接受后/投影前」双提交
   * 崩溃窗时注入真进程死亡用；生产不配置（undefined）零行为变化。
   */
  readonly onResearchReportPublishAccepted?: (facts: {
    readonly activityId: string;
    readonly reportId: string;
    readonly receiptKey: string;
  }) => void;
  /**
   * MR-6 R5 author application 追加（有界私有诊断钩子；受控测试/诊断注入面，同
   * onResearchReportPublishAccepted 缝 idiom）：单目标文件效果完成之后、该目标
   * occurrence settle 之前同步回调（项目写锁内）。仅在复现「效果后/结算前」真
   * 进程死亡窗时注入用；生产不配置（undefined）零行为变化。
   */
  readonly onAuthorApplyPreSettle?: (facts: {
    readonly occurrenceKey: string;
    readonly targetId: string;
    readonly targetKind: string;
  }) => void;
  /**
   * MR-3 M2 接缝 C/D：MCP OAuth redirect 转发回调（service onOAuthRedirect 透传；
   * oauthRedirectUrl 未配置时 OAuth server 在 connect 处 typed 拒绝
   * 'oauth-unconfigured'——安全缺省，本回调不触发）。url 非 secret。
   */
  readonly onMcpOAuthRedirect?: (serverId: string, url: URL) => void;
  /**
   * MR-5/MR-3 M5 P2：可选 CodeMode 装配缝（缺省整块跳过——Base 行为不变）。
   * 提供时：openClosureCodeModeLayer（或注入 layer）自幂等 apply closure_codemode
   * schema（独立版本线 v1，同一 adapter），extension `closure.codemode`（工具
   * `code_mode`，replay:'unsafe'）install 进本 host 唯一 runtime registry，
   * registerCodeModeManifests 登记宿主 manifests（outer/本地/global 默认需确认；
   * store/load 免确认）。安装 ≠ 暴露：native-turn tools:[] 精确选择语义不变。
   * onInstalled 是受控注入面（同 supportsNativeModel 缝 idiom）：回吐宿主真实
   * services/authority 供验证/后续产品接线，不产生 renderer/script 权力。
   */
  readonly codeMode?: {
    readonly layer?: ClosureCodeModeLayer;
    readonly localTools?: readonly CodeModeLocalTool[];
    readonly globalTools?: readonly CodeModeGlobalTool[];
    readonly mcpLeaves?: readonly CodeModeMcpLeaf[];
    readonly budgets?: Partial<CodeModeBudgets>;
    readonly scriptVersion?: string;
    readonly onInstalled?: (installed: {
      services: PiGatewayServices;
      authority: ClosurePiAuthority;
    }) => void;
  };
  /**
   * MR-6 R1 / MR-3：研究车道装配（opt-in；缺省整块跳过——Base 行为不变）。提供时：
   * openResearchLane 构造 per-project ResearchLane（宿主事实表 v6 + session doc
   * families `closure.research*`），extension `closure.research-runs`（task
   * `closure.researchCardRun`，typed 持久化输入冷恢复）install 进本 host 唯一
   * runtime registry，modelAdmissionGuard/afterResponse 接入研究预算镜。公开入口
   * 仅经 ClosureDialogueHost.research lane 面；不默认启用任何工具/模型路由——
   * R1 卡以显式 tools:[] 语义运行（R2..R6 扩展，见 runtime/research/index.ts）。
   */
  readonly research?: true;
  /**
   * D5 run-budget：宿主侧 ordinary originating-run plan 库（trusted——host 注入的
   * 已批 plan 解析面；renderer/caller 提供的 cap/path/approved 不是权威）。producer
   * 载荷只带 `runPlan.planId` 引用，cap 由本库解析加载后冻结。未配置 ≡ 显式
   * plan 声明 typed 拒绝（run-budget-plan-unresolvable，fail-closed 零 I/O，无
   * legacy paid 重发）——normal App/manual 配置是独立资格门，未配置宿主不声称
   * 有已测 ordinary budget。缺省（undefined）+ 无声明 = 既有 standalone 语义。
   */
  readonly runBudgetPlans?: Pick<import('../runPlanStore').RunBudgetPlanStore, 'resolve'>;
  /**
   * MR-4/MR-3 M4 R4：LCM 派生索引装配缝（缺省整块跳过——无 lcm 选项项目行为
   * 不变）。提供时透传 openClosurePiDurableRuntime 的 lcm 选项（projectPath 由
   * host 绑定，caller 无路径权限）；runtime.lcm 仅经 host 内部面
   * （R4 materials 门面 qualified search/expand）消费，不经 renderer 直接暴露。
   */
  readonly lcm?: {
    readonly budgets?: LcmHostBudgets;
    readonly projectKbSearch?: LcmProjectKbPort;
    readonly rerank?: LcmRerankPort;
  };
  /**
   * MR-6 R4 / MR-3：材料谱系门面装配（`research` 门内 additive；缺省整块跳过）。
   * 提供时：ClosureMaterialsLane（consultation/citation/manifest/packet 落库 +
   * 有界查询 8 views + MCP raw envelope 留存/回读 + CodeMode 证据回读 + LCM
   * qualified search/expand）在 research/activity lane 之后装配，经
   * ClosureDialogueHost.materials 惰性解析。安装 ≠ 暴露：native-turn tools:[]
   * 精确语义不变；门面按当前活动限定读。
   */
  readonly materials?: true;
  /**
   * MR-6 R5 / MR-3：exact author application lane 装配（`research` 门内 additive；
   * 缺省整块跳过）。提供时：ClosureAuthorApplicationLane（stage/decide/apply/
   * detail/repair-index）在 materials 门面之后装配，经
   * ClosureDialogueHost.authorApplication 惰性解析。批准权威/逐目标真值都复用
   * 既有 native authority/occurrence 面（closure_pi_decisions +
   * closure_pi_occurrences + host schema10 提案行）；安装 ≠ 暴露：门面不新增
   * native-turn 工具，renderer 无 approved 直通。
   */
  readonly authorApplication?: true;
}

/** MR-2/MR-3 M2 接缝：host 侧 MCP 装配 lane。service 生命周期（actor 同源构造、
 * config 重载失效、connect/disconnect）与 extension 的 registry install/uninstall
 * 都收在 host；extension 对象不离开 host（对外只回名字与登记事实）。 */
export interface ClosureDialogueMcpLane {
  /** 解析/迁移 `.orison/mcp.json` 文本（经 service：config 消失/变更的已连接 server 同步失效）。 */
  loadConfig(jsonText: string): Promise<{ servers: MigratedServerConfig[] }>;
  /** 连接 + 发现 + manifest/权限登记；extension 以 `closure.mcp.<serverId>` install 进 runtime registry。 */
  connectServer(serverId: string): Promise<ClosureMcpConnectSummary>;
  /** 撤销决定/凭据/owner 后按名从 registry 移除该 server 的 extension。 */
  disconnectServer(serverId: string, reason?: string): Promise<void>;
  /** 配置面状态投影（service 委托；host 未开时空数组）。 */
  listServers(): { serverId: string; configRevision: string; connected: boolean }[];
  /** M2 接缝 D：catalog 工具条目投影（显式选择输入——native turn input.tools 按名准入）。 */
  listEntries(
    serverId: string,
  ): { hostId: string; providerSafeName: string; description?: string }[];
  /** Explicit catalog selection; does not grant approval or inject unselected tools. */
  selectNativeTools(hostIds: readonly string[]): readonly PiNativeToolSpec[];
  /**
   * M2 接缝 D：宿主签发 MCP 工具确认决定（recordMcpApproval 锚定签发时
   * authority/manifest 基线 + canonical params）。renderer 载荷只是签发请求，
   * 不是权限；漂移/未知 session/host = typed 拒绝。
   */
  approveToolCall(input: {
    sessionId: string;
    hostId: string;
    params: Record<string, unknown>;
    expiresAtMs?: number;
  }): { decisionId: string; payloadHash: string };
  /** M2 接缝 D：OAuth 诊断投影（MR-2 redactForDiagnostics；未连接/无 OAuth = undefined）。 */
  oauthDiagnostics(serverId: string): Promise<unknown>;
}

/** connectServer 的 host 面结果——extension 对象留在 host 内部，只回名字。 */
export interface ClosureMcpConnectSummary {
  readonly status: McpConnectResult['status'];
  readonly extensionName: string;
  readonly entries: McpConnectResult['entries'];
  readonly diff: McpConnectResult['diff'];
}

/** One whole-set recall admission item: the genuine committed reply identity and the
 * (possibly narrowed) current read context derived from it. Callers never supply
 * their own proof — the host re-derives both inside its transaction. */
/** Trusted main callback: synchronous return only. This does not prove arbitrary JS callback purity. */
export type SynchronousRecallConsumer<T> = (() => T) &
  (T extends PromiseLike<unknown> ? never : unknown);

export interface RecallReadSetItem {
  identity: WorkbenchRecallIdentity;
  context: NativeReadContext;
  /** Actual qualification records retained independently of rebuilt context refs.
   * An explicit empty set denotes project-only native source validation. */
  sourceQualifications: readonly SourceQualification[];
}

export interface PiNativeSourceUpdatePublicationInput {
  readonly operation: PiNativeOperationRef;
  readonly toolOccurrence: import('@closure/shared-contracts').PiNativeLiveToolOccurrence;
  readonly expectedContextSha256: string;
  readonly expectedGeneration: { readonly episodeId: string; readonly generation: number };
}
export interface PiNativeSourceUpdatePublication {
  readonly operation: PiNativeOperationRef;
  readonly packetHash: string;
  readonly originalEntryId: string;
  readonly chapterId: string;
  readonly episodeId: string;
  readonly generation: number;
  readonly product: import('@closure/shared-contracts').SourceRef;
  readonly qualification: import('@closure/shared-contracts').DerivedQualification;
  readonly answers: DerivedAxisUsageNativeCompletions;
  readonly publication: {
    readonly invocationKey: string;
    readonly occurrenceKey: string;
    readonly paramsHash: string;
    readonly manifestRevision: string;
    readonly receipt: import('@closure/shared-contracts').PiNativeChapterSourceMutationReceipt;
  };
  readonly sourceAnnotations?: import('@closure/shared-contracts').SourceBoundAnnotation[];
}
export interface NativeSourceUpdatePublicationPorts {
  readNativeSourceUpdatePublication(
    input: PiNativeSourceUpdatePublicationInput,
    captureFinalRead?: (assertCurrent: () => void, assertSourcesCurrent: () => void) => void,
  ): Promise<PiNativeSourceUpdatePublication>;
}

export interface NativeWorkbenchModePort {
  setNativeWorkbenchMode?(input: {
    projectPath: string;
    sessionId: string;
    state: 'discussion' | 'execution';
  }): Promise<import('@closure/shared-contracts').WorkbenchAuthority>;
}

export type NativeAxisCompletionPorts = Required<
  Pick<DerivedAxisUsageNativePorts, 'readNativeSourceUpdateAxisCompletions'>
>;

export interface ClosureDialogueHost {
  prepareNativeDocSummaryContext(input: {
    context: import('../../../ipc/toolHandlers/types').ToolHandlerContext;
    toolId: 'setting_md_update' | 'save_craft_doc';
    filePath: string;
  }): Promise<DocSummaryNativeContext | undefined>;
  readonly routeNativeDocSummary: DocSummaryNativeRouter;
  runSdkNwmIndex<T>(
    input: SdkNwmNativeIndexInput,
    runPlan: { readonly planId: string },
    execute: (action: SdkNwmNativeIndexAction) => Promise<T>,
  ): Promise<T>;
  withSdkNwmQueryAuthority<T>(
    input: SdkNwmNativeQueryInput,
    execute: (authority: SdkNwmOperationAuthority) => Promise<T>,
  ): Promise<T>;
  readAtlasSourceUpdatePublication: AcceptedPublicationReader;
  readAtlasToolChange(ctx: AtlasAgentToolContext): Promise<AtlasNativeAgentResult | undefined>;
  executeAtlasToolChange(ctx: AtlasAgentToolContext): Promise<AtlasNativeAgentResult>;
  readHeldAtlasOperationSettlement(
    identity: AtlasOuterIdentity,
  ): Promise<AtlasAgentOperationResult | undefined>;
  executeAtlasToolOperation(ctx: AtlasAgentToolContext): Promise<AtlasAgentOperationResult>;
  readAtlasToolOperation(ctx: AtlasAgentToolContext): Promise<ToolExecuteResponse | undefined>;
  readAtlasCapabilities(ctx: AtlasAgentToolContext): Promise<AtlasForwardCapability>;
  installAtlas(
    input: Omit<AtlasNativeInstallation, 'runtime' | 'actor' | 'context'>,
  ): Promise<ReturnType<typeof installAtlasNativeHost>>;
  /** Main owns this installation for its live document/navigation lifetime. */
  installCharacterGraph(
    input: Omit<CharacterGraphNativeInstallation, 'runtime' | 'actor' | 'context'>,
  ): Promise<ReturnType<typeof installCharacterGraphNativeHost>>;
  /** Main-only author overview. Existing accepted publisher proof, never model scope/admission. */
  readAuthorSourceUpdatePublication(
    input: {
      expectedSource: import('@closure/shared-contracts').SourceRef;
      episodeId: string;
      generation: number;
    },
    context: import('../../../narrativeTime/scenePlanService').ScenePlanHostContext,
    captureFinalRead?: (assertCurrent: () => void) => void,
  ): Promise<PiNativeSourceUpdatePublication>;
  /** Explicit author image start only; current held owner remains private. */
  ensureImageOperationApi(caller: ImageOperationCaller): Promise<ImageOperationApi>;
  /** Existing held runtime only; may install its in-memory image service. */
  heldImageOperationApi(caller: ImageOperationCaller): ImageOperationApi;
  /** Explicit Main project parse action only; reads do not activate a parser. */
  registerDocumentParser(assertAdmission?: () => void): Promise<void>;
  /** Fresh Main state request over the original registered owner; no activation. */
  admitDocumentParserStateRead(assertAdmission: () => void): (() => void) | undefined;
  /** Existing registered Task10 owner only; never activates a parser on read. */
  readonly documentParseIndexRead: DocumentParseIndexRead;
  /** Same held Task10 registration pair, selected by its full namespace; no activation. */
  getDocumentParseIndexResources(
    namespace: DocumentParseOriginal['namespace'],
  ): DocumentParseIndexResources;
  /** Main-only original owner bookend; no caller-supplied signal or new admission. */
  captureOriginalRequestBookend(
    input: NativeOriginalRequestBookendInput,
  ): NativeOriginalRequestBookend;
  /** Queued variant for async IPC/tool readers so concurrent reads do not fail on SQLite queue contention. */
  captureOriginalRequestBookendQueued(
    input: NativeOriginalRequestBookendInput,
  ): Promise<NativeOriginalRequestBookend>;
  /** Held live parent across tool completions; never derives lifetime from a tool signal. */
  captureOriginalRequestParentQueued(
    input: NativeOriginalRequestBookendInput,
  ): Promise<NativeOriginalRequestParent>;
  /** Closed main-only maintenance; never exposed through NativeDialoguePorts. */
  drainForRestore(owner: NativeRestoreWriteOwner): Promise<void>;
  /** Main manual-restore aftermath only; no model or task scheduler startup. */
  invalidateForSourceRestore(): Promise<number>;
  /** Main-only display projection; never continuation/admission authority. */
  readSessionPresentationHistory(
    input: PiNativeSessionHistoryInput,
  ): Promise<PiNativeSessionHistoryResult>;
  ensureLocalSessionConversation(
    input: { projectPath: string; sessionId: string },
    assertCurrent?: () => void,
  ): Promise<import('@closure/shared-contracts').WorkbenchLocalSessionResult>;
  /** Main-only whole-set recall admission (2026-10-24): one queued native transaction
   * re-derives every item's committed reply proof and re-runs the exact Questions
   * resolve guards for the whole set, then consumes synchronously inside that
   * transaction. A host method — never a NativeDialoguePorts member. */
  withCurrentRecallReadSet<T>(
    items: readonly RecallReadSetItem[],
    consume: SynchronousRecallConsumer<T>,
  ): Promise<T>;
  /** Main-only owner derivation for the collective seam's asynchronous qualification
   * phase (2026-10-24): the root ancestor operation whose ordinary completed-root
   * resolve qualifies this basis's source basis. Read-only; never a grant, and
   * never a NativeDialoguePorts member. */
  currentRecallReadSetOwner(
    basis: import('@closure/shared-contracts').WorkbenchRecallBasis,
  ): Promise<PiNativeOperationRef>;
  /** 注入 agent runtime 的 native 端口（进程内函数缝，不经 IPC）。 */
  readonly ports: NativeDialoguePorts &
    NativeAxisCompletionPorts &
    NativeSourceUpdatePublicationPorts &
    NativeWorkbenchModePort;
  /** MR-2 M2 接缝：MCP 工具以 native extension 进本 host 的 runtime registry。 */
  readonly mcp: ClosureDialogueMcpLane;
  /** Explicit author action initialization only; passive presentation uses a readonly snapshot. */
  ensureAuthorApplicationLane(): Promise<ClosureAuthorApplicationLane>;
  /** Exact author application lane (`authorApplication` option; live for V20 DeepInquiry & AgentPanel). */
  readonly authorApplication: ClosureAuthorApplicationLane | undefined;
  /** 项目关闭时收口（harness.close：seal admission → settle → close storage）。 */
  close(): Promise<void>;
}

/** per-project 持有态（一个 host 实例一个项目；跨项目调用拒绝）。 */
export interface ProjectHostState {
  runtime: ClosurePiDurableRuntime;
  imageOperations?: ImageOperationProjectService;
  authorActionWriter: ReturnType<typeof createNativeAuthorActionWriter>;
  gateway: GatewayModelsHandle;
  context: Context;
  /** mapKey → Conversation 句柄（重开后按 session_map 重建）。 */
  conversations: Map<string, Conversation>;
  /** 并集注册的工具声明（新工具增量并入；运行期不收缩——资源延迟回收，spec §7）。 */
  toolSpecs: Map<string, PiNativeToolSpec>;
  toolExecute: Map<string, PiNativeToolExecute>;
  rawToolExecute: Map<string, PiNativeToolExecute>;
  /** conversationId → native tool task ID → committed source (event projection only). */
  occurrenceByCall: Map<string, Map<string, { sourceMessageId: string; callIndex: number }>>;
  /** conversationId → 任一可信 terminal 标记（admission 清 / tools barrier 消费）。 */
  anyTerminalRound: Map<string, boolean>;
  /** D2-I02：conversationId → 在途轮次所有权令牌（准入先于一切共享态变更）。 */
  activeTurns: Map<
    string,
    {
      settled: Promise<{ error?: unknown }>;
      requestId: string;
      abort: AbortSignal;
      lifetime: AbortController;
    }
  >;
  toolVisibility: Map<string, TurnToolVisibility>;
  toolErrorPolicies: Map<string, TurnToolErrorPolicy>;
  contextUsageEvents: Map<
    string,
    { token: object; abort: AbortSignal; onEvent: (event: PiNativeTurnEvent) => void }
  >;
  /** D2-I02：`conversationId\u0000requestId` → 完整 assignment canonical hash（进程生命周期内保留）。 */
  turnIdentity: Map<string, string>;
  /** D2-I01：conversationId → 在途轮次签发事实（guard 在每次物理 attempt 事务内消费）。 */
  admittedFacts: Map<string, AdmittedTurnFacts>;
  externalOwnerAuthority: Map<string, ExternalAuthoritySnapshot>;
  /** D2-I03：`run:${runId}` → card run 执行器（任务创建前注册，run() 内消费）。 */
  cardRunExecutors: Map<string, () => Promise<TurnOutcome>>;
  /** D2-I03：`cardId\u0000commandId` → 接纳串行链（行读→行写/任务创建/回填原子窗）。 */
  cardRunCommandLocks: Map<string, Promise<unknown>>;
  /** MR-3 D3：conversationId → 本轮准入的宿主侧 stop markers（循环适配车道；轮次结束清理）。 */
  stopMarkers: Map<string, readonly string[]>;
  /** MR-3 D3：conversationId → 最近一次 afterResponse 的 marker 命中（tools barrier 同步消费）。 */
  markerHit: Map<string, boolean>;
  /**
   * MR-3 D3-B01：conversationId → 本轮准入的宿主侧轮数上限（缺省无——不设隐式
   * 默认）。计数 committed assistant responses（afterResponse 递增），在下一物理
   * 模型 admission 事务内由 modelAdmissionGuard 预检——保险丝在派发前，不是事后。
   */
  turnRoundBudget: Map<string, number>;
  /** MR-3 D3-B01：conversationId → 本轮已 committed assistant responses（轮次结束清零）。 */
  turnAssistantRounds: Map<string, number>;
  /**
   * D5 run-budget：conversationId → 本轮 resolved originating-run 冻结块（null =
   * 本轮显式解析为 standalone 无预算；miss = 恢复窗——非在途轮的物理请求由
   * attemptRunBudget seam 走 durable 最新绑定回读）。executeTurn 在任何共享态
   * 变更前解析并登记；轮次结束清理。gate（binding 暂存/reseed 比对）与
   * services（admission 预留）经闭包消费。
   */
  activeRunBudget: Map<string, PiRunBudgetBindingBlock | null>;
  /**
   * MR-3 D5（root 修正 A4，已移除）：one-shot `replayed` 不再用进程内
   * `oneshotCompleted` Set——进程局部状态不是权威重放元数据。现由 durable 证据
   * 派生：本提交零 assistant projection 事件 + 已提交 answer entry 存在 ⇒ replayed
   * （跨进程成立；native D-PORT-02 admission 保证零物理调用）。
   */
  /** MR-2/MR-3 M2 接缝：lazy 项目级 MCP 服务（actor 与 runtime 同字面量构造）。 */
  mcpService: McpProjectService | undefined;
  /** serverId → 已 install 的 MCP extension（disconnect/close 按对象名移除）。 */
  mcpExtensions: Map<string, Extension>;
  /**
   * MR-3 M2 接缝 C：已播撒 MCP session-scope 权威的 native conversation id 集
   * （extension 派发 sessionId = native conversationId；host 级去重避免每轮重复
   * authority 写。catalog 变化由 service reseed 自动刷新）。
   */
  mcpSeededConversations: Set<string>;
  /**
   * MR-3 D3 mcp-entry：agent-tools extension 上次 install 的注册名集快照（\u0000
   * 连接 key）。MCP 工具名由 connected MCP extension 提供（registry 后写同名覆盖
   * 先写——MR-2 §6 合成次序），不得再进本 extension 注册集；connect/disconnect
   * 改变 MCP-resident 名集时据此重装，防同名遮蔽回退。
   */
  agentToolsNamesKey: string;
  /**
   * MR-5/MR-3 M5 P2：codeMode extension 已安装（host open 静态装配，不动态增删）。
   * `code_mode` 名由 extension 提供（registry 先装），agent-tools 后装不得同名
   * 覆盖（last-write-wins 遮蔽——与 MCP-resident 名同规则，ensureTools 消费）。
   */
  codeModeInstalled: boolean;
  closed: boolean;
}

import type { AdmittedTurnFacts } from './admittedTurnGuards';
export {
  assertNativeToolSourceInTx,
  assertNativeHttpSuccessorInTx,
  evaluateAdmittedTurnFacts,
  type AdmittedTurnFacts,
} from './admittedTurnGuards';

/** turn 执行结果（dialogue/child/card 共用；card 车道由 native task 结果承载）。 */
/** 一轮 turn 的宿主终局（MR-6 R1 research lane 消费——export 供 lane typed 引用）。 */
export interface TurnOutcome {
  status: 'completed' | 'aborted' | 'error';
  answerEntryId?: string;
  error?: string;
}

/** D2-I03：card run 的 native coordinator task 输入（run 行 ↔ task 绑定真值）。 */
export interface CardRunTaskInput {
  readonly runId: string;
  readonly cardId: string;
  readonly commandId: string;
  readonly conversationId: string;
}

export const AGENT_TOOLS_EXTENSION_NAME = 'closure.agent-tools';
export const IMPORT_API = 'closure-import';
export const BRIDGE_API = 'external-bridge';
export const CARD_RUNS_EXTENSION_NAME = 'closure.card-runs';
export const CARD_RUN_TASK_NAME = 'closure.cardRun';
// CR-40：replay/恢复窗 evidence 回读的有界分页上限（50/页 × 40 页 = 2000 条——对单
// conversation 一次性会话量级充分；耗尽仍未见 entry = typed throw，不静默空回放）。
export const REPLAY_EVIDENCE_MAX_PAGES = 40;
import { TURN_CONTROLS_REVISION } from './admittedTurnGuards';
export { TURN_CONTROLS_REVISION };
export interface NativeTurnControls {
  jsonCompletionAllowance?: PiNativeOneShotInput['jsonCompletionAllowance'];
  markdownOutputAllocation?: PiNativeOneShotInput['markdownOutputAllocation'];
  recoveredAuthorQuestion?: PiNativeTurnInput['recoveredAuthorQuestion'];
  recoverySessionId?: string;
  cliBudget?: import('@closure/shared-contracts').CliObservedBudget;
  cliExecutionSource?: import('@closure/shared-contracts').CliExecutionSource;
  apiOnlyOutputCap?: true;
  apiOnlyGenerationKeys?: NativeConfiguredRole['apiOnlyGenerationKeys'];
  version: 1;
  originRequestId: string;
  modelRef: ModelRef;
  fallbacks: readonly GenerateFallbackEntry[];
  maxRounds: number | null;
  toolErrorPolicy?: PiNativeTurnInput['toolErrorPolicy'];
  outputCapTokens?: number;
  validatedBound?: GatewayModelHardLimits;
  budgetRef: string | null;
  nativeParents: readonly { conversationId: string; cancelGeneration: number }[];
  /** Positive original controls, captured only with a new canonical admission. */
  thinkingLevel?: PiNativeThinkingLevel;
  suppliedThinkingLevel?: PiNativeThinkingLevel | null;
  generation?: PiNativeGenerationControls | null;
  toolManifest?: readonly PiNativeToolSpec[];
  toolManifestRefs?: readonly string[];
  permissionMode?: string;
}

export function originalThinkingControl(
  controls: NativeTurnControls,
): PiNativeThinkingLevel | undefined {
  if (controls.cliBudget === undefined) return controls.thinkingLevel;
  if (!Object.hasOwn(controls, 'suppliedThinkingLevel'))
    throw new Error('native-one-shot-original-control-snapshot-unavailable');
  if (controls.suppliedThinkingLevel === null) return undefined;
  if (
    !['auto', 'off', 'low', 'medium', 'high', 'max'].includes(
      controls.suppliedThinkingLevel as string,
    )
  )
    throw new Error('native-one-shot-original-thinking-unsupported');
  return controls.suppliedThinkingLevel;
}

export const TOOL_VISIBILITY_REVISION = 'closure.tool-visibility';

export interface TurnToolVisibility {
  token: object;
  conversation: Conversation;
  requestId: string;
  candidates: readonly PiNativeToolSpec[];
  selection: readonly PiNativeToolSpec[];
  resolveTools: NonNullable<PiNativeTurnInput['resolveTools']>;
  abort: AbortSignal;
  preparedTask?: string;
  refreshedTask?: string;
  failure?: string;
}

export interface TurnToolErrorPolicy {
  token: object;
  requestId: string;
  abort: AbortSignal;
  preparedTask?: string;
  observation?: NativeToolRoundObservation;
  rounds: NativeToolRoundScope[];
  failure?: string;
}

export function exactToolSubset(
  candidates: readonly PiNativeToolSpec[],
  selection: readonly PiNativeToolSpec[],
): readonly PiNativeToolSpec[] {
  if (!Array.isArray(selection)) throw new Error('tool-refresh-selection-invalid');
  const seen = new Set<string>();
  let previous = -1;
  return selection.map((spec) => {
    if (spec === null || typeof spec !== 'object' || typeof spec.id !== 'string')
      throw new Error('tool-refresh-selection-invalid');
    if (seen.has(spec.id)) throw new Error(`tool-refresh-duplicate: ${spec.id}`);
    seen.add(spec.id);
    const index = candidates.findIndex((candidate) => candidate.id === spec.id);
    if (index < 0) throw new Error(`tool-refresh-unknown: ${spec.id}`);
    if (JSON.stringify(spec) !== JSON.stringify(candidates[index]))
      throw new Error(`tool-refresh-definition: ${spec.id}`);
    if (index <= previous) throw new Error(`tool-refresh-order: ${spec.id}`);
    previous = index;
    return candidates[index];
  });
}

export function canonicalizeToolSubset(
  candidates: readonly PiNativeToolSpec[],
  selection: readonly PiNativeToolSpec[],
): readonly PiNativeToolSpec[] {
  if (!Array.isArray(selection)) throw new Error('tool-refresh-selection-invalid');
  const seen = new Set<string>();
  const matched: { index: number; spec: PiNativeToolSpec }[] = [];
  for (const spec of selection) {
    if (spec === null || typeof spec !== 'object' || typeof spec.id !== 'string')
      throw new Error('tool-refresh-selection-invalid');
    if (seen.has(spec.id)) throw new Error(`tool-refresh-duplicate: ${spec.id}`);
    seen.add(spec.id);
    const index = candidates.findIndex((candidate) => candidate.id === spec.id);
    if (index < 0) throw new Error(`tool-refresh-unknown: ${spec.id}`);
    if (JSON.stringify(spec) !== JSON.stringify(candidates[index]))
      throw new Error(`tool-refresh-definition: ${spec.id}`);
    matched.push({ index, spec: candidates[index] });
  }
  matched.sort((a, b) => a.index - b.index);
  return matched.map((item) => item.spec);
}

/** Stable owner identity for normal project admission and native recovery. */
export function closureDialogueOwnerId(projectPath: string): string {
  return `desktop-main:${projectPath}`;
}

export const liveNativeChapterChainChecks = new Map<
  string,
  Set<(parentSessionId: string) => boolean>
>();

export function isNativeChapterChainLiveInProcess(
  projectPath: string,
  parentSessionId: string,
): boolean {
  if (!projectPath || !parentSessionId) return false;
  const normalized = normalizeProjectKey(resolve(projectPath));
  for (const [key, checks] of liveNativeChapterChainChecks) {
    if (key !== normalized) continue;
    for (const check of checks) {
      if (check(parentSessionId)) return true;
    }
  }
  return false;
}

export const sessionRefusal = (detail: string): never => {
  throw new PiAdmissionAuthorityError('policy-denied', detail);
};

export const isNativePermissionMode = (value: string): value is SessionPermissionMode =>
  value === 'discussion' ||
  value === 'execution' ||
  value === 'readonly' ||
  value === 'suggest' ||
  value === 'auto';

export const permitsNativeMode = (permissions: readonly string[], requested: string): boolean =>
  isNativePermissionMode(requested) &&
  (permissions.includes('*') ||
    permissions.some(
      (permission) =>
        isNativePermissionMode(permission) &&
        (requested !== 'execution' || permission === 'execution'),
    ));

export const nativeId = (value: string): number => {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    return sessionRefusal('native-session-invalid-native-id');
  }
  return Number(value);
};

export type ConfiguredOrigin =
  | DiscussionClaimOrigin
  | {
      kind: 'operation';
      operation: PiNativeOperationRef;
      role: string;
      enhanced?: NativeEnhancedAttemptBinding;
      toolOccurrence?: PiNativeLiveToolOccurrence;
      readonlyFallback?: {
        version: 1;
        failed: PiNativeOperationRef;
        target: PiNativeOperationRef;
        facts: ReturnType<typeof qualifyReadonlyWriterFailure>;
      };
    }
  | { kind: 'preparation'; witness: PiNativePreparationWitness; role: 'vision' }
  | {
      kind: 'vision';
      sessionId: string;
      originalRequestId: string;
      toolOccurrence?: PiNativeLiveToolOccurrence;
      role: 'vision';
    };
export const assertConfiguredRoleControls = (
  selection: NativeConfiguredRole,
  controls: NativeTurnControls,
): void => {
  const sameJson = (left: unknown, right: unknown) =>
    canonicalJsonHash(JSON.parse(JSON.stringify(left ?? null))) ===
    canonicalJsonHash(JSON.parse(JSON.stringify(right ?? null)));
  if (
    !sameJson(controls.modelRef, selection.modelRef) ||
    !sameJson(controls.fallbacks, selection.fallbacks) ||
    controls.thinkingLevel !== selection.thinkingLevel ||
    !sameJson(controls.generation, selection.generation) ||
    (selection.maxOutputTokens !== undefined &&
      (controls.outputCapTokens === undefined ||
        controls.outputCapTokens > selection.maxOutputTokens))
  )
    return sessionRefusal('native-operation-assignment-mismatch');
  if (
    selection.permissionMode !== undefined &&
    !permitsNativeMode([selection.permissionMode], controls.permissionMode ?? 'readonly')
  )
    return sessionRefusal('native-operation-role-permission-exceeded');
  exactToolSubset(
    captureToolManifest(selection.toolCandidates ?? []),
    resolveTurnControlsToolManifest(controls),
  );
};

export type NativeOriginalOriginInput = {
  sessionId: string;
  originalRequestId: string;
  modelRef: ModelRef;
  fallbacks?: readonly GenerateFallbackEntry[];
  thinkingLevel?: PiNativeThinkingLevel;
  generation?: PiNativeGenerationControls;
  maxOutputTokens?: number;
  planId?: string;
  expectedConversationId?: string;
  toolOccurrence?: PiNativeLiveToolOccurrence;
  configuredRoleWitness?: true;
  acceptedToolSource?: NativeAuthorToolSourceRef;
  nativeAuthorParamsHash?: string;
};
export interface NativeOwnerReadContext {
  authority: Pick<ClosurePiAuthority, 'adjudicateInTx'>;
  classifyAmbiguous: (
    tx: BetterSqliteTransactionContext,
    row: NativeOperationAttemptRow,
    block: PiRunBudgetBindingBlock,
  ) => string | undefined;
  activeExternal: (
    conversationId: string,
  ) => ReturnType<NativeExternalTurn['originalAdmission']> | undefined;
  hasExternal: (conversationId: string) => boolean;
  chapterContinuation: (
    tx: BetterSqliteTransactionContext,
    sessionId: string,
    requestId: string,
  ) => ReturnType<typeof captureNativeChapterContinuationWitness> | undefined;
  summaryContinuation: (
    tx: BetterSqliteTransactionContext,
    input: NativeOriginalOriginInput,
  ) => boolean;
  withChapterScope: <T>(ref: PiNativeOperationRef, run: () => T) => T;
  receiptScope: (operation: PiNativeOperationRef) => PiNativeOperationRef;
  discussionHistory: ReturnType<typeof createWorkbenchDiscussionReadSelectors>['history'];
}
export type NativeReadTail<T extends readonly unknown[]> = T extends readonly [
  unknown,
  ...infer Rest,
]
  ? Rest
  : never;

export type DialogueHostAllPorts = NativeDialoguePorts &
  NativeAxisCompletionPorts &
  NativeSourceUpdatePublicationPorts &
  NativeWorkbenchModePort;

export type ReadContextSourceValidationScope = {
  readonly operationKey: string;
  readonly conversationId: string;
  readonly bindingSha256: string;
  readonly validator: () => void | Promise<void>;
  readonly parent?: ReadContextSourceValidationScope;
  active: boolean;
};

export type EnhancedPreflightOutcome =
  | {
      kind: 'verdict';
      verdict: {
        effective: boolean;
        pending: boolean;
        references: NativeEnhancedGoalState['classificationReferences'];
      };
      originalMediaRatings?: NativeEnhancedGoalState['originalMediaRatings'];
    }
  | { kind: 'error'; error: unknown };

export type ChapterAuthor = NonNullable<
  Parameters<NonNullable<NativeDialoguePorts['readNativeChapterCheckpoint']>>[0]['author']
>;

export interface CardRunRow {
  run_id: string;
  card_id: string;
  conversation_id: string;
  command_id: string;
  input_revision: number;
  attempt: number;
  owner_epoch: number;
  budget_lineage: string;
  payload_hash: string;
  status: 'running' | 'completed' | 'aborted' | 'failed';
  sealed_result_json: string | null;
  /** D2-I03：绑定的 native coordinator task（null = 任务创建前的接纳行）。 */
  native_task_id: string | null;
}

export type SourceUpdateRecoveryIntent = {
  operation: PiNativeOperationRef;
  conversationId: string;
  requestId: string;
  data: Record<string, unknown>;
  historyHash: string;
  plan: SourceUpdateResumePlan;
  configHash: string;
  qualifications: SourceQualification[];
};
