import type {
  CliExecutionSource,
  CliObservedBudget,
  GenerateFallbackEntry,
  ModelRef,
  NativeDialoguePorts,
  PiNativeGenerationControls,
  PiNativeOneShotInput,
  PiNativeOperationRef,
  PiNativeThinkingLevel,
  PiNativeToolExecute,
  PiNativeToolSpec,
  PiNativeTurnEvent,
  PiNativeTurnInput,
  PiRunBudgetBindingBlock,
  SourceQualification,
} from '@closure/shared-contracts';
import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Extension } from '@earendil-works/pi-durable';
import type { ImageOperationProjectService } from '../../../../imageStudio/imageOperation';
import type { McpProjectService } from '@closure/pi-runtime-host/mcp';
import type { ExternalAuthoritySnapshot } from '@closure/pi-runtime-host/runtime/piDurable/externalAuthoritySnapshot';
import type { ClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import type { GatewayModelHardLimits, GatewayModelsHandle } from '@closure/pi-runtime-host/runtime/piDurable/modelsGateway';
import type { createNativeAuthorActionWriter } from '../../nativeAuthorActionWrite';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import type { NativeConfiguredRole } from '@closure/pi-runtime-host/runtime/piDurable/nativeOperation';
import type { NativeToolRoundObservation } from '@closure/pi-runtime-host/runtime/piDurable/nativeToolRoundEvidence';
import type { SourceUpdateResumePlan } from '@closure/pi-runtime-host/runtime/piDurable/sourceUpdateResumeFacts';
import type { NativeToolRoundScope } from '@closure/pi-runtime-host/runtime/piDurable/toolErrorRounds';
import type { AdmittedTurnFacts } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/guards/admittedTurnFacts';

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
  /** MR-3 D3-B01：conversationId → 本轮准入的宿主侧轮数上限（缺省无）。 */
  turnRoundBudget: Map<string, number>;
  /** MR-3 D3-B01：conversationId → 本轮已 committed assistant responses（轮次结束清零）。 */
  turnAssistantRounds: Map<string, number>;
  /** D5 run-budget：conversationId → 本轮 resolved originating-run 冻结块。 */
  activeRunBudget: Map<string, PiRunBudgetBindingBlock | null>;
  /** MR-2/MR-3 M2 接缝：lazy 项目级 MCP 服务（actor 与 runtime 同字面量构造）。 */
  mcpService: McpProjectService | undefined;
  /** serverId → 已 install 的 MCP extension（disconnect/close 按对象名移除）。 */
  mcpExtensions: Map<string, Extension>;
  /** MR-3 M2 接缝 C：已播撒 MCP session-scope 权威的 native conversation id 集。 */
  mcpSeededConversations: Set<string>;
  /** MR-3 D3 mcp-entry：agent-tools extension 上次 install 的注册名集快照（\u0000 连接 key）。 */
  agentToolsNamesKey: string;
  /** MR-5/MR-3 M5 P2：codeMode extension 已安装（host open 静态装配，不动态增删）。 */
  codeModeInstalled: boolean;
  closed: boolean;
}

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
// CR-40：replay/恢复窗 evidence 回读的有界分页上限（50/页 × 40 页 = 2000 条）。
export const REPLAY_EVIDENCE_MAX_PAGES = 40;
export const TURN_CONTROLS_REVISION = 'closure.turn-controls';
export const TOOL_VISIBILITY_REVISION = 'closure.tool-visibility';

export interface NativeTurnControls {
  jsonCompletionAllowance?: PiNativeOneShotInput['jsonCompletionAllowance'];
  markdownOutputAllocation?: PiNativeOneShotInput['markdownOutputAllocation'];
  recoveredAuthorQuestion?: PiNativeTurnInput['recoveredAuthorQuestion'];
  recoverySessionId?: string;
  cliBudget?: CliObservedBudget;
  cliExecutionSource?: CliExecutionSource;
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
