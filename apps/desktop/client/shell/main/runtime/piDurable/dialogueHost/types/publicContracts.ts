import type {
  DecisionRequest,
  DerivedQualification,
  ImageOperationApi,
  ModelRef,
  NativeDialoguePorts,
  NativeReadContext,
  PiNativeChapterSourceMutationReceipt,
  PiNativeLiveToolOccurrence,
  PiNativeOperationRef,
  PiNativeSessionHistoryInput,
  PiNativeSessionHistoryResult,
  PiNativeToolSpec,
  SourceBoundAnnotation,
  SourceLifecycleReadPort,
  SourceQualification,
  SourceRef,
  WorkbenchAuthority,
  WorkbenchLocalSessionResult,
  WorkbenchRecallBasis,
  WorkbenchRecallIdentity,
} from '@closure/shared-contracts';
import type { projectDocumentSchema } from '@closure/shared-contracts';
import type { Context } from '@earendil-works/chord/context';
import type { AtlasAgentToolContext, AtlasNativeAgentResult } from '../../../../atlas/agentActions';
import type {
  AtlasForwardCapability,
  AtlasOuterIdentity,
} from '../../../../atlas/agentOperationProof';
import type { AtlasAgentOperationResult } from '../../../../atlas/agentOperationRecords';
import type {
  AtlasNativeInstallation,
  installAtlasNativeHost,
} from '../../../../atlas/nativeActions';
import type {
  CharacterGraphNativeInstallation,
  installCharacterGraphNativeHost,
} from '../../../../characterGraph/nativeOwner';
import type {
  DerivedAxisUsageNativeCompletions,
  DerivedAxisUsageNativePorts,
} from '../../../../db/derivedAxisUsage';
import type {
  DocSummaryNativeContext,
  DocSummaryNativeRouter,
} from '@closure/storage-engine/db/docSummaryNativeRoute';
import type { SdkNwmOperationAuthority } from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import type {
  ImageOperationCaller,
  ImageOperationProjectService,
} from '../../../../imageStudio/imageOperation';
import type { ToolExecuteResponse, ToolHandlerContext } from '../../../../ipc/toolHandlers/types';
import type { McpConnectResult, MigratedServerConfig } from '@closure/pi-runtime-host/mcp';
import type { LocalLlamaDecisionRuntime } from '@closure/pi-runtime-host/model/localLlama/owner';
import type { AcceptedPublicationReader } from '../../../../narrativeTime/acceptedPatchTimes';
import type { ScenePlanHostContext } from '../../../../narrativeTime/scenePlanService';
import type { DocumentParseOriginal } from '@closure/media-research/research/documentParseJob';
import type {
  DocumentParseIndexRead,
  DocumentParseIndexResources,
} from '../../../../research/documentParseService';
import type {
  ClosureCodeModeLayer,
  CodeModeBudgets,
  CodeModeGlobalTool,
  CodeModeLocalTool,
  CodeModeMcpLeaf,
} from '@closure/pi-runtime-host/runtime/codeMode';
import type {
  LcmHostBudgets,
  LcmProjectKbPort,
  LcmRerankPort,
} from '@closure/pi-runtime-host/runtime/lcm';
import type { resolveModel } from '@closure/pi-runtime-host/runtime/modelGateway/modelResolution';
import type { ClosureAuthorApplicationLane } from '../../../researchAuthor';
import type { ClosurePiAuthority } from '@closure/pi-runtime-host/runtime/piDurable/authority';
import type {
  GatewayServicesOptions,
  PiGatewayServices,
} from '@closure/pi-runtime-host/runtime/piDurable/gatewayServices';
import type { GatewayModelsHandle } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { NativeDecisionQualification } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionExecutor';
import type { NativeEnhancedClassificationPolicy } from '../../nativeEnhancedClassification';
import type { NativeEnhancedDecisionOriginal } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionAdmission';
import type {
  NativeOriginalRequestBookend,
  NativeOriginalRequestBookendInput,
  NativeOriginalRequestParent,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOriginalRequestBookend';
import type { NativeRestoreWriteOwner } from '@closure/pi-runtime-host/runtime/piDurable/nativeRestoreAuthorWrite';
import type { RunBudgetPlanStore } from '@closure/pi-runtime-host/runtime/piDurable/runPlanStore';
import type { SdkNwmNativeIndexAction, SdkNwmNativeIndexInput } from '../../sdkNwmIndexAction';
import type { SdkNwmNativeQueryInput } from '../../sdkNwmNative';

export type ProjectDocument = ReturnType<typeof projectDocumentSchema.parse>;

/** Marks Shell's built-in authoritative enhanced goal restorers (setting-summary / world-extraction)
 * so startup replay from workflow.ts never throws native-enhanced-restorer-conflict (#829). */
export const BUILTIN_ENHANCED_GOAL_RESTORERS = new WeakSet<object>();

export interface ClosureDialogueHostOptions {
  /** Exact registered backend/runtime/policy qualification. Missing local/vector
   * policy is an explicit refusal, never a guessed probability threshold. */
  readonly enhancedDecisionQualification?: (input: {
    readonly selection: NativeEnhancedDecisionOriginal['selection'];
    readonly request: DecisionRequest;
  }) => NativeDecisionQualification;
  /** Registered classifier capacity/recipe; absent capacity stays pending without I/O. */
  readonly enhancedClassificationPolicy?: NativeEnhancedClassificationPolicy;
  readonly localDecisionRuntime?: LocalLlamaDecisionRuntime;
  readonly resolveLocalDecisionRuntime?: () => LocalLlamaDecisionRuntime | undefined;
  /** Normal main assembly injects the canonical producer; absence never qualifies source references. */
  readonly workbenchSources?: SourceLifecycleReadPort;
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
   * MR-6 R1 / MR-3：研究车道装配（opt-in；缺省整块跳过——Base 行为不变）。
   */
  readonly research?: true;
  /**
   * D5 run-budget：宿主侧 ordinary originating-run plan 库。
   */
  readonly runBudgetPlans?: Pick<RunBudgetPlanStore, 'resolve'>;
  /**
   * MR-4/MR-3 M4 R4：LCM 派生索引装配缝（缺省整块跳过）。
   */
  readonly lcm?: {
    readonly budgets?: LcmHostBudgets;
    readonly projectKbSearch?: LcmProjectKbPort;
    readonly rerank?: LcmRerankPort;
  };
  /**
   * MR-6 R4 / MR-3：材料谱系门面装配（`research` 门内 additive；缺省整块跳过）。
   */
  readonly materials?: true;
  /**
   * MR-6 R5 / MR-3：exact author application lane 装配（`research` 门内 additive；缺省整块跳过）。
   */
  readonly authorApplication?: true;
}

/** MR-2/MR-3 M2 接缝：host 侧 MCP 装配 lane。 */
export interface ClosureDialogueMcpLane {
  loadConfig(jsonText: string): Promise<{ servers: MigratedServerConfig[] }>;
  connectServer(serverId: string): Promise<ClosureMcpConnectSummary>;
  disconnectServer(serverId: string, reason?: string): Promise<void>;
  listServers(): { serverId: string; configRevision: string; connected: boolean }[];
  listEntries(
    serverId: string,
  ): { hostId: string; providerSafeName: string; description?: string }[];
  selectNativeTools(hostIds: readonly string[]): readonly PiNativeToolSpec[];
  approveToolCall(input: {
    sessionId: string;
    hostId: string;
    params: Record<string, unknown>;
    expiresAtMs?: number;
  }): { decisionId: string; payloadHash: string };
  oauthDiagnostics(serverId: string): Promise<unknown>;
}

/** connectServer 的 host 面结果——extension 对象留在 host 内部，只回名字。 */
export interface ClosureMcpConnectSummary {
  readonly status: McpConnectResult['status'];
  readonly extensionName: string;
  readonly entries: McpConnectResult['entries'];
  readonly diff: McpConnectResult['diff'];
}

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
  readonly toolOccurrence: PiNativeLiveToolOccurrence;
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
  readonly product: SourceRef;
  readonly qualification: DerivedQualification;
  readonly answers: DerivedAxisUsageNativeCompletions;
  readonly publication: {
    readonly invocationKey: string;
    readonly occurrenceKey: string;
    readonly paramsHash: string;
    readonly manifestRevision: string;
    readonly receipt: PiNativeChapterSourceMutationReceipt;
  };
  readonly sourceAnnotations?: SourceBoundAnnotation[];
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
  }): Promise<WorkbenchAuthority>;
  recoverChapterCheckpointOnAuthorAbort?(input: {
    projectPath: string;
    parentSessionId: string;
    expectedRunId?: string;
    reason?: string;
    cancelFailed?: boolean;
  }): Promise<{
    readonly sealed: boolean;
    readonly runId?: string;
    readonly alreadySealed?: boolean;
  }>;
}

export type NativeAxisCompletionPorts = Required<
  Pick<DerivedAxisUsageNativePorts, 'readNativeSourceUpdateAxisCompletions'>
>;

export type DialogueHostAllPorts = NativeDialoguePorts &
  NativeAxisCompletionPorts &
  NativeSourceUpdatePublicationPorts &
  NativeWorkbenchModePort;

export interface ClosureDialogueHost {
  prepareNativeDocSummaryContext(input: {
    context: ToolHandlerContext;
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
      expectedSource: SourceRef;
      episodeId: string;
      generation: number;
    },
    context: ScenePlanHostContext,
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
  /** Safe Fail-Closed reconciliation of orphaned `consumed` chapter checkpoints from prior crashed/failed runs. */
  reconcileOrphanedChapterCheckpoints(parentSessionId?: string): Promise<number>;
  ensureLocalSessionConversation(
    input: { projectPath: string; sessionId: string },
    assertCurrent?: () => void,
  ): Promise<WorkbenchLocalSessionResult>;
  /** Main-only whole-set recall admission. */
  withCurrentRecallReadSet<T>(
    items: readonly RecallReadSetItem[],
    consume: SynchronousRecallConsumer<T>,
  ): Promise<T>;
  /** Main-only owner derivation for the collective seam's asynchronous qualification phase. */
  currentRecallReadSetOwner(basis: WorkbenchRecallBasis): Promise<PiNativeOperationRef>;
  /** 注入 agent runtime 的 native 端口（进程内函数缝，不经 IPC）。 */
  readonly ports: DialogueHostAllPorts;
  /** MR-2 M2 接缝：MCP 工具以 native extension 进本 host 的 runtime registry。 */
  readonly mcp: ClosureDialogueMcpLane;
  /** Explicit author action initialization only; passive presentation uses a readonly snapshot. */
  ensureAuthorApplicationLane(): Promise<ClosureAuthorApplicationLane>;
  /** Exact author application lane (`authorApplication` option; live for V20 DeepInquiry & AgentPanel). */
  readonly authorApplication: ClosureAuthorApplicationLane | undefined;
  /** 项目关闭时收口（harness.close：seal admission → settle → close storage）。 */
  close(): Promise<void>;
}

export type { ImageOperationProjectService };
