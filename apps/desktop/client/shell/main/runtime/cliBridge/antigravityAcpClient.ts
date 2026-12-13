import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type ContentBlock,
  type InitializeResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptResponse,
  type SessionConfigOption,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable';
import { z } from 'zod';
import {
  logDisqualifiedAcpToolCall,
  type DisqualifiedAcpToolCallEvent,
} from './antigravityAcpDiagnostics';
import { DEFAULT_SLASH_COMMANDS, DEFAULT_SLASH_COMMAND_SET } from './antigravityAcpOutputFilter';

export type { DisqualifiedAcpToolCallEvent };

const isCompatibleAcpProtocolVersion = (version: unknown): boolean =>
  typeof version === 'number'
    ? Number.isInteger(version) && version >= 1 && version <= PROTOCOL_VERSION
    : typeof version === 'string' &&
      /^(\d+)(?:\.\d+)*$/.test(version.trim()) &&
      Number(version.trim().split('.')[0]) >= 1 &&
      Number(version.trim().split('.')[0]) <= PROTOCOL_VERSION;

const LEGACY_OWNED_MCP_TOOL_PATTERN = /^(?:Run\s+)?mcp_novel[-_]writing_([A-Za-z0-9_-]+)$/;
const FAMILY_EFFORT_MODEL_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/i;
const DEFAULT_SOFT_CANCEL_DRAIN_MS = 3_500;
const DEFAULT_SESSION_CLOSE_TIMEOUT_MS = 2_000;

const flattenSelectOptions = (
  option: Extract<SessionConfigOption, { type: 'select' }>,
): readonly { readonly value: string }[] =>
  option.options.flatMap((entry) => ('options' in entry ? entry.options : [entry]));
const findSelectConfigOption = (
  options: readonly SessionConfigOption[],
  id: 'model' | 'thought_level',
): Extract<SessionConfigOption, { type: 'select' }> | undefined => {
  const found = options.find((option) => option.id === id && option.type === 'select');
  return found?.type === 'select' ? found : undefined;
};
const isMethodNotFoundError = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === -32601;
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const buildOwnedMcpToolPattern = (expectedServerName: string): RegExp =>
  expectedServerName === 'novel-writing'
    ? LEGACY_OWNED_MCP_TOOL_PATTERN
    : new RegExp(`^(?:Run\\s+)?mcp_${escapeRegExp(expectedServerName)}_([A-Za-z0-9_-]+)$`);
const parseOwnedMcpToolLabelWithPattern = (label: unknown, pattern: RegExp): string | undefined =>
  typeof label === 'string' ? pattern.exec(label.trim())?.[1] : undefined;

const pickDenyOutcome = (options: ReadonlyArray<{ optionId: string; kind: string }>) => {
  const denied = options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always');
  return {
    outcome: denied
      ? ({ outcome: 'selected', optionId: denied.optionId } as const)
      : ({ outcome: 'cancelled' } as const),
  };
};

function unrefDelay(ms: number): { promise: Promise<void>; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settle!: () => void;
  const promise = new Promise<void>((resolve) => {
    settle = resolve;
    timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref?.();
  });
  return {
    promise,
    cancel: () => {
      if (timer !== undefined) clearTimeout(timer);
      settle();
    },
  };
}

const reportedModelsSchema = z.object({
  currentModelId: z.string().min(1),
  availableModels: z
    .array(z.object({ modelId: z.string().min(1) }))
    .min(1)
    .refine((values) => new Set(values.map((value) => value.modelId)).size === values.length),
});

const configValueSchema = z.object({ value: z.string() });
const selectedConfigSchema = z.object({
  currentValue: z.string(),
  options: z.array(z.union([z.object({ options: z.array(configValueSchema) }), configValueSchema])),
});

const isModelIdentityOption = (option: SessionConfigOption) =>
  option.id === 'model' ||
  option.id === 'thought_level' ||
  option.category === 'model' ||
  option.category === 'model_config' ||
  option.category === 'thought_level';
const modelIdentityConfig = (options: SessionConfigOption[]) =>
  options
    .filter(isModelIdentityOption)
    .map((option) => ({ id: option.id, value: option.currentValue }));
const sameModelConfig = (
  left: ReturnType<typeof modelIdentityConfig>,
  right: ReturnType<typeof modelIdentityConfig>,
) =>
  left.length === right.length &&
  left.every((s) => right.some((o) => o.id === s.id && o.value === s.value));

/** Validate the selected snapshot once at the external confirmation boundary. */
function confirmedModelConfig(options: SessionConfigOption[], error: string) {
  const relevant = options.filter(isModelIdentityOption);
  // Repeated selector IDs make confirmation ambiguous; unrelated IDs are not our contract.
  if (new Set(relevant.map((option) => option.id)).size !== relevant.length) throw new Error(error);
  for (const option of relevant) {
    if (option.type !== 'select') continue;
    const selected = selectedConfigSchema.safeParse(option);
    if (
      !selected.success ||
      !selected.data.options
        .flatMap((value) => ('options' in value ? value.options : [value]))
        .some((value) => value.value === selected.data.currentValue)
    )
      throw new Error(error);
  }
  return modelIdentityConfig(relevant);
}

export interface AntigravityAcpStreams {
  readonly input: ReadableStream<Uint8Array>;
  readonly output: WritableStream<Uint8Array>;
}
export interface AntigravityAcpModelSelection {
  readonly selectedModelId: string;
  /** Only actual exact current/config readback, never a setter ACK. */
  readonly reportedModelId?: string;
}
export interface AntigravityAcpClientOptions {
  readonly isAllowedMcpTool?: (toolName: string) => boolean;
  readonly onDisqualifiedToolCall?: (event: DisqualifiedAcpToolCallEvent) => void;
}

export interface AcpSessionOpenSpec {
  readonly request: NewSessionRequest;
  readonly onUpdate: (update: SessionUpdate) => void;
  /**
   * Per-session MCP server prefix lock:
   * - `null`: plain-text zero-tool session; rejects all permission requests.
   * - `string`: permits only `mcp_<expectedMcpServerName>_<tool>` matching `isAllowedMcpTool`.
   * Defaults to `'novel-writing'` when omitted.
   */
  readonly expectedMcpServerName?: string | null;
  readonly isAllowedMcpTool?: (toolName: string) => boolean;
  readonly onDisqualifiedToolCall?: (event: DisqualifiedAcpToolCallEvent) => void;
  readonly onRetireStart?: (reason?: unknown) => void | Promise<void>;
}

export interface AcpSessionCallbacksBinding {
  readonly onUpdate: (update: SessionUpdate) => void;
  readonly isAllowedMcpTool?: (toolName: string) => boolean;
  readonly onDisqualifiedToolCall?: (event: DisqualifiedAcpToolCallEvent) => void;
}

export interface AcpMultiplexSessionHandle {
  readonly sessionId: string;
  readonly response: NewSessionResponse;
  readonly signal: AbortSignal;
  readonly closed: Promise<void>;
  readonly slashCommands: ReadonlySet<string>;
  rebindCallbacks(next: AcpSessionCallbacksBinding | null): void;
  selectModel(modelId: string, signal: AbortSignal): Promise<AntigravityAcpModelSelection>;
  prompt(prompt: ContentBlock[], signal: AbortSignal): Promise<PromptResponse>;
  cancel(): Promise<void>;
  retire(reason?: unknown): Promise<void>;
}

export interface AntigravityAcpRouterOptions {
  /** Legacy single-session wrapper compatibility: close entire wire on slot fault. */
  readonly closeConnectionOnSlotFault?: boolean;
  readonly softCancelDrainMs?: number;
  readonly sessionCloseTimeoutMs?: number;
  readonly onSlotOpened?: (sessionId: string) => void;
  readonly onSlotSettled?: (sessionId: string) => void;
}

interface InternalSessionHandle extends AcpMultiplexSessionHandle {
  readonly isBusy: boolean;
  closeSessionStrict(signal: AbortSignal): Promise<void>;
}

class RouterSessionSlot implements InternalSessionHandle {
  readonly sessionId: string;
  readonly response: NewSessionResponse;
  readonly signal: AbortSignal;
  readonly closed: Promise<void>;

  prompting = false;
  selecting = false;
  retired = false;
  promptInFlight?: Promise<PromptResponse>;

  private readonly controller = new AbortController();
  private readonly expectedMcpServerName: string | null;
  private readonly mcpPattern: RegExp | null;
  private readonly observedToolCalls = new Map<string, string | null>();
  private readonly warnedDisqualifiedToolCallIds = new Set<string>();
  private readonly collectedSlashCommands = new Set<string>(DEFAULT_SLASH_COMMANDS);
  private callbacks: AcpSessionCallbacksBinding | null;
  private selectedModelConfig?: ReturnType<typeof modelIdentityConfig>;
  private reportedModels?: z.infer<typeof reportedModelsSchema>;
  private advertisedModelIds?: readonly string[];
  private configRevision = 0;
  private modelIdentityRevision = 0;
  private legacySelection?: { config?: ReturnType<typeof modelIdentityConfig>; updated(): void };
  private retiringPromise?: Promise<void>;
  private settledNotified = false;
  private closedResolve!: () => void;
  private readonly onConnectionAbort: () => void;

  constructor(
    private readonly router: AntigravityAcpConnectionRouter,
    session: NewSessionResponse,
    readonly spec: AcpSessionOpenSpec,
  ) {
    this.sessionId = session.sessionId;
    this.response = session;
    this.callbacks = {
      onUpdate: spec.onUpdate,
      isAllowedMcpTool: spec.isAllowedMcpTool,
      onDisqualifiedToolCall: spec.onDisqualifiedToolCall,
    };
    const expected =
      spec.expectedMcpServerName === undefined ? 'novel-writing' : spec.expectedMcpServerName;
    this.expectedMcpServerName = expected;
    this.mcpPattern = expected === null ? null : buildOwnedMcpToolPattern(expected);
    this.signal = AbortSignal.any([this.controller.signal, router.signal]);
    this.closed = new Promise<void>((resolve) => {
      this.closedResolve = resolve;
    });

    const reported = reportedModelsSchema.safeParse(
      'models' in session ? session.models : undefined,
    );
    if (reported.success) {
      this.reportedModels = reported.data;
      this.advertisedModelIds = reported.data.availableModels.map((model) => model.modelId);
    }

    this.onConnectionAbort = () => {
      this.fail(this.router.signal.reason ?? new Error('cli-acp-process-exited'));
      this.finalizeConnectionAbort();
    };
    if (router.signal.aborted) this.onConnectionAbort();
    else router.signal.addEventListener('abort', this.onConnectionAbort, { once: true });
  }

  get isBusy(): boolean {
    return this.prompting || this.selecting;
  }
  get slashCommands(): ReadonlySet<string> {
    return this.collectedSlashCommands;
  }
  rebindCallbacks(next: AcpSessionCallbacksBinding | null): void {
    if (this.retired || next === null) {
      this.callbacks = null;
      this.observedToolCalls.clear();
      this.warnedDisqualifiedToolCallIds.clear();
      return;
    }
    this.callbacks = { ...next };
  }
  fail(error: unknown): void {
    if (!this.controller.signal.aborted)
      this.controller.abort(error ?? new DOMException('ACP session aborted', 'AbortError'));
  }
  parseToolLabel(label: unknown): string | undefined {
    return this.mcpPattern ? parseOwnedMcpToolLabelWithPattern(label, this.mcpPattern) : undefined;
  }

  evaluatePermission(params: {
    sessionId: string;
    toolCall?: { toolCallId?: string; title?: string | null; kind?: string | null; name?: unknown };
    options: ReadonlyArray<{ optionId: string; kind: string }>;
  }): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } {
    const tc = params.toolCall;
    const activeCallbacks = this.callbacks;
    if (
      !this.retired &&
      !this.signal.aborted &&
      this.prompting &&
      this.mcpPattern !== null &&
      activeCallbacks !== null &&
      activeCallbacks.isAllowedMcpTool &&
      tc &&
      (tc.kind === undefined || tc.kind === null || tc.kind === 'other')
    ) {
      const rawName = tc.name;
      const fromName = this.parseToolLabel(rawName);
      const fromTitle = this.parseToolLabel(tc.title);
      const observed =
        typeof tc.toolCallId === 'string' ? this.observedToolCalls.get(tc.toolCallId) : undefined;
      const nameDisqualified = typeof rawName === 'string' && !fromName;
      const titleDisqualified = typeof tc.title === 'string' && !fromTitle;
      const candidates = [fromName, fromTitle, observed ?? undefined].filter(
        (v): v is string => v !== undefined,
      );
      if (
        !nameDisqualified &&
        !titleDisqualified &&
        observed !== null &&
        candidates.length > 0 &&
        new Set(candidates).size === 1 &&
        activeCallbacks.isAllowedMcpTool(candidates[0]!)
      ) {
        const allowed = params.options.find((o) => o.kind === 'allow_once');
        if (allowed) return { outcome: { outcome: 'selected', optionId: allowed.optionId } };
      }
    }
    return pickDenyOutcome(params.options);
  }

  handleUpdate(update: SessionUpdate): void {
    if (this.retired) return;
    if (
      this.callbacks !== null &&
      (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
    ) {
      const callId = update.toolCallId;
      const rawName = (update as { name?: unknown }).name;
      const fromName = this.parseToolLabel(rawName);
      const fromTitle = this.parseToolLabel(update.title);
      const disqualified =
        this.mcpPattern === null ||
        (update.kind !== undefined && update.kind !== 'other') ||
        (typeof rawName === 'string' && !fromName) ||
        (typeof update.title === 'string' && !fromTitle) ||
        (fromName !== undefined && fromTitle !== undefined && fromName !== fromTitle);
      if (
        typeof callId === 'string' &&
        (this.observedToolCalls.has(callId) || this.observedToolCalls.size < 256)
      ) {
        const resolved = fromName ?? fromTitle;
        const prev = this.observedToolCalls.get(callId);
        if (
          disqualified ||
          prev === null ||
          (prev !== undefined && resolved !== undefined && prev !== resolved)
        ) {
          this.observedToolCalls.set(callId, null);
        } else if (resolved !== undefined) {
          this.observedToolCalls.set(callId, resolved);
        }
      }
      if (update.sessionUpdate === 'tool_call' && disqualified) {
        const shouldEmitWarning =
          typeof callId !== 'string' ||
          (!this.warnedDisqualifiedToolCallIds.has(callId) &&
            this.warnedDisqualifiedToolCallIds.size < 256);
        if (shouldEmitWarning) {
          if (typeof callId === 'string') this.warnedDisqualifiedToolCallIds.add(callId);
          const event: DisqualifiedAcpToolCallEvent = {
            sessionId: this.sessionId,
            expectedMcpServerName: this.expectedMcpServerName,
            ...(typeof callId === 'string' && callId.trim() ? { toolCallId: callId } : {}),
            ...(typeof rawName === 'string' && rawName.trim() ? { toolName: rawName } : {}),
            ...(typeof update.title === 'string' && update.title.trim()
              ? { title: update.title }
              : {}),
            ...(typeof update.kind === 'string' && update.kind.trim() ? { kind: update.kind } : {}),
          };
          logDisqualifiedAcpToolCall(event);
          try {
            this.callbacks.onDisqualifiedToolCall?.(event);
          } catch {}
        }
      }
    }
    if (update.sessionUpdate === 'available_commands_update') {
      const commands = (update as { availableCommands?: ReadonlyArray<{ name?: unknown }> })
        .availableCommands;
      if (Array.isArray(commands)) {
        for (const cmd of commands) {
          const name = cmd && typeof cmd.name === 'string' ? cmd.name.trim() : '';
          if (name) this.collectedSlashCommands.add(name);
        }
      }
    }
    if (update.sessionUpdate === 'config_option_update') {
      // ACP updates contain the full option set. Unrelated settings may
      // change, but every confirmed model/thought value must stay frozen.
      const current = modelIdentityConfig(update.configOptions);
      if (!sameModelConfig(current, modelIdentityConfig(this.response.configOptions ?? []))) {
        this.reportedModels = undefined;
        this.modelIdentityRevision++;
      }
      this.response.configOptions = update.configOptions;
      this.configRevision++;
      if (this.legacySelection) {
        try {
          const confirmed = confirmedModelConfig(
            update.configOptions,
            'cli-acp-model-selection-mismatch',
          );
          if (
            this.legacySelection.config &&
            !sameModelConfig(confirmed, this.legacySelection.config)
          )
            throw new Error('cli-acp-model-selection-mismatch');
          this.legacySelection.config = confirmed;
          this.legacySelection.updated();
        } catch (error) {
          return this.router.faultSlot(this, error);
        }
      }
      if (this.selectedModelConfig && !sameModelConfig(current, this.selectedModelConfig))
        return this.router.faultSlot(this, new Error('cli-acp-selected-model-changed'));
    }
    const activeCallbacks = this.callbacks;
    if (!this.prompting || activeCallbacks === null) return;
    try {
      activeCallbacks.onUpdate(update);
    } catch (error) {
      this.router.faultSlot(this, error);
    }
  }

  private async applySetConfigOption(
    configId: string,
    value: string,
    cancelSignal: AbortSignal,
  ): Promise<SessionConfigOption[]> {
    const revision = this.configRevision;
    const modelRevision = this.modelIdentityRevision;
    const response = await this.router.requestSetConfigOption(
      { sessionId: this.sessionId, configId, value },
      cancelSignal,
    );
    const confirmed = response.configOptions?.find((option) => option.id === configId);
    if (confirmed?.type !== 'select' || confirmed.currentValue !== value) {
      throw new Error('cli-acp-model-selection-mismatch');
    }
    const responseConfig = confirmedModelConfig(
      response.configOptions,
      'cli-acp-model-selection-mismatch',
    );
    if (revision === this.configRevision) {
      this.response.configOptions = response.configOptions;
    } else if (
      sameModelConfig(responseConfig, modelIdentityConfig(this.response.configOptions ?? []))
    ) {
      // Keep the newer notification snapshot (e.g. unrelated option additions) whose model identity matches.
    } else if (modelRevision === this.modelIdentityRevision) {
      // Intervening config_option_update only echoed the pre-mutation model identity (e.g. delayed Step 1
      // echo from agy 1.5.14 arriving while Step 2 set_config_option is in flight); adopt the newer response.
      this.response.configOptions = response.configOptions;
    } else {
      throw new Error('cli-acp-model-selection-mismatch');
    }
    return this.response.configOptions ?? [];
  }

  async selectModel(modelId: string, signal: AbortSignal): Promise<AntigravityAcpModelSelection> {
    signal.throwIfAborted();
    this.signal.throwIfAborted();
    if (this.retired || this.prompting || this.selecting)
      throw new Error('acp-spike-session-state');
    this.selecting = true;
    const cancelSignal = AbortSignal.any([signal, this.signal]);
    try {
      const configOptions = this.response.configOptions ?? [];
      const model = findSelectConfigOption(configOptions, 'model');
      if (!model) throw new Error('cli-acp-model-selection-unavailable');
      const values = flattenSelectOptions(model);

      // Path 1: exact `modelId` directly advertised in `configOptions[model]`.
      if (values.some((option) => option.value === modelId)) {
        // Once a public mutation is attempted, session/new no longer establishes
        // current identity, including when the remote side returns an error.
        this.reportedModels = undefined;
        this.selectedModelConfig = undefined;
        const latest = await this.applySetConfigOption(model.id, modelId, cancelSignal);
        this.selectedModelConfig = confirmedModelConfig(latest, 'cli-acp-model-selection-mismatch');
        return { selectedModelId: modelId, reportedModelId: modelId };
      }

      // Already-current variant explicitly confirmed by session/new `models` readback (zero RPCs).
      const reported = this.reportedModels;
      if (
        reported?.currentModelId === modelId &&
        reported.availableModels.some((option) => option.modelId === modelId) &&
        !reported.availableModels.some(
          (option) => option.modelId === model.currentValue && option.modelId !== modelId,
        )
      ) {
        this.selectedModelConfig = confirmedModelConfig(
          configOptions,
          'cli-acp-selected-model-unavailable',
        );
        return { selectedModelId: modelId, reportedModelId: reported.currentModelId };
      }

      // Path 2: standard ACP `session/set_config_option` (`model` family + `thought_level` effort).
      const split = FAMILY_EFFORT_MODEL_RE.exec(modelId);
      if (split) {
        const family = split[1]!;
        const effort = split[2]!.toLowerCase();
        const initialEffortCfg = findSelectConfigOption(configOptions, 'thought_level');
        if (
          values.some((option) => option.value === family) &&
          initialEffortCfg !== undefined &&
          (model.currentValue !== family || initialEffortCfg.currentValue !== effort)
        ) {
          let currentOptions = configOptions;
          try {
            if (model.currentValue !== family) {
              this.reportedModels = undefined;
              this.selectedModelConfig = undefined;
              currentOptions = await this.applySetConfigOption(model.id, family, cancelSignal);
            }
            const effortCfg = findSelectConfigOption(currentOptions, 'thought_level');
            const effortValues = effortCfg ? flattenSelectOptions(effortCfg) : [];
            if (!effortCfg || !effortValues.some((option) => option.value === effort)) {
              throw new Error('cli-acp-selected-model-unavailable');
            }
            if (effortCfg.currentValue !== effort) {
              this.reportedModels = undefined;
              this.selectedModelConfig = undefined;
              currentOptions = await this.applySetConfigOption(effortCfg.id, effort, cancelSignal);
            }
            const finalModel = findSelectConfigOption(currentOptions, 'model');
            const finalEffort = findSelectConfigOption(currentOptions, 'thought_level');
            if (finalModel?.currentValue !== family || finalEffort?.currentValue !== effort) {
              throw new Error('cli-acp-model-selection-mismatch');
            }
            this.selectedModelConfig = confirmedModelConfig(
              currentOptions,
              'cli-acp-model-selection-mismatch',
            );
            // Spec §32 honesty red line: never fabricate `reportedModelId` by joining family + thought_level.
            return { selectedModelId: modelId };
          } catch (error) {
            if (!isMethodNotFoundError(error)) {
              throw error;
            }
          }
        }
      }

      // Path 3: legacy `session/set_model` fallback gated by advertised model list and
      // reported server version (no brittle `agentInfo.name` or `1.5.x` version hardcoding).
      if (
        !this.router.initialization?.agentInfo?.version ||
        !this.advertisedModelIds?.includes(modelId)
      ) {
        throw new Error('cli-acp-selected-model-unavailable');
      }
      confirmedModelConfig(this.response.configOptions ?? [], 'cli-acp-selected-model-unavailable');
      this.reportedModels = undefined;
      this.selectedModelConfig = undefined;
      return await this.selectLegacyModel(modelId, signal);
    } catch (error) {
      if (signal.aborted) throw signal.reason;
      if (this.signal.aborted) throw this.signal.reason;
      this.router.isolateSlotMutationError(this, error);
      throw error;
    } finally {
      this.selecting = false;
    }
  }

  private async selectLegacyModel(
    modelId: string,
    signal: AbortSignal,
  ): Promise<AntigravityAcpModelSelection> {
    let updated!: () => void;
    const configUpdated = new Promise<void>((resolve) => {
      updated = resolve;
    });
    const pending = {
      updated,
      config: undefined as ReturnType<typeof modelIdentityConfig> | undefined,
    };
    this.legacySelection = pending;
    const stopped = AbortSignal.any([signal, this.signal]);
    let abort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(stopped.reason);
      stopped.addEventListener('abort', abort, { once: true });
      if (stopped.aborted) abort();
    });
    try {
      return await Promise.race([
        aborted,
        (async () => {
          const response = await this.router.requestRaw(
            'session/set_model',
            { sessionId: this.sessionId, modelId },
            stopped,
          );
          if (!z.object({}).safeParse(response).success)
            throw new Error('cli-acp-model-selection-mismatch');
          await configUpdated;
          stopped.throwIfAborted();
          const exact = this.response.configOptions?.find(
            (option) => option.id === 'model',
          )?.currentValue;
          if (
            typeof exact === 'string' &&
            this.advertisedModelIds?.includes(exact) &&
            exact !== modelId
          ) {
            throw new Error('cli-acp-model-selection-mismatch');
          }
          this.selectedModelConfig = pending.config;
          return { selectedModelId: modelId };
        })(),
      ]);
    } finally {
      stopped.removeEventListener('abort', abort);
      this.legacySelection = undefined;
      pending.updated();
    }
  }

  async prompt(prompt: ContentBlock[], signal: AbortSignal): Promise<PromptResponse> {
    signal.throwIfAborted();
    this.signal.throwIfAborted();
    if (this.retired || this.prompting || this.selecting) throw new Error('acp-spike-prompt-state');
    this.prompting = true;
    this.observedToolCalls.clear();
    this.warnedDisqualifiedToolCallIds.clear();

    // Track actual remote prompt settlement without stopWaitingOnCancel so
    // retire() can softly drain in-flight inference up to 3.5s on cancel/finish.
    const rawPrompt = this.router.requestPromptUnabandoned({ sessionId: this.sessionId, prompt });
    this.promptInFlight = rawPrompt;
    void rawPrompt.then(
      () => {
        if (this.promptInFlight === rawPrompt) this.promptInFlight = undefined;
      },
      () => {
        if (this.promptInFlight === rawPrompt) this.promptInFlight = undefined;
      },
    );

    const combined = AbortSignal.any([signal, this.signal]);
    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(combined.reason);
      if (combined.aborted) onAbort();
      else combined.addEventListener('abort', onAbort, { once: true });
    });

    try {
      return await Promise.race([rawPrompt, aborted]);
    } finally {
      combined.removeEventListener('abort', onAbort);
      this.prompting = false;
      this.observedToolCalls.clear();
      this.warnedDisqualifiedToolCallIds.clear();
    }
  }

  async cancel(): Promise<void> {
    if ((this.prompting || this.promptInFlight !== undefined) && !this.router.signal.aborted) {
      await this.router.notifySessionCancel(this.sessionId);
    }
  }

  async closeSessionStrict(signal: AbortSignal): Promise<void> {
    if (this.retired || this.prompting || this.selecting)
      throw new Error('acp-spike-close-session-state');
    this.retired = true;
    this.callbacks = null;
    this.router.detachSlot(this.sessionId);
    try {
      if (this.router.initialization?.agentCapabilities?.sessionCapabilities?.close) {
        await this.router.requestCloseSession(
          { sessionId: this.sessionId },
          AbortSignal.any([signal, this.router.signal]),
        );
      }
    } finally {
      this.router.signal.removeEventListener('abort', this.onConnectionAbort);
      this.closedResolve();
      this.notifySettledOnce();
    }
  }

  retire(reason?: unknown): Promise<void> {
    if (this.retiringPromise) return this.retiringPromise;
    this.retired = true;
    this.prompting = false;
    this.callbacks = null;
    this.observedToolCalls.clear();
    this.fail(reason ?? new DOMException('ACP session retired', 'AbortError'));
    this.retiringPromise = (async () => {
      await Promise.resolve(this.spec.onRetireStart?.(reason)).catch(() => {});
      const inFlight = this.promptInFlight;
      if (inFlight !== undefined && !this.router.signal.aborted) {
        await this.router.notifySessionCancel(this.sessionId).catch(() => {});
        const drainTimer = unrefDelay(this.router.softCancelDrainMs);
        let drained = true;
        try {
          drained = await Promise.race([
            inFlight.then(
              () => true,
              () => true,
            ),
            this.router.closed.then(() => true),
            drainTimer.promise.then(() => false),
          ]);
        } finally {
          drainTimer.cancel();
        }
        if (!drained && !this.router.signal.aborted) {
          // Detach immediately so callers never hang past 3.5s, while holding
          // the router slot settlement callback until background finish/close.
          this.router.detachSlot(this.sessionId);
          this.router.signal.removeEventListener('abort', this.onConnectionAbort);
          this.closedResolve();
          void (async () => {
            await Promise.race([inFlight.catch(() => {}), this.router.closed]);
            await this.sendBoundedSessionClose();
            this.notifySettledOnce();
          })();
          return;
        }
      }
      this.router.detachSlot(this.sessionId);
      await this.sendBoundedSessionClose();
      this.router.signal.removeEventListener('abort', this.onConnectionAbort);
      this.closedResolve();
      this.notifySettledOnce();
    })();
    return this.retiringPromise;
  }

  private finalizeConnectionAbort(): void {
    if (this.retiringPromise) return;
    this.retired = true;
    this.prompting = false;
    this.callbacks = null;
    this.observedToolCalls.clear();
    this.router.detachSlot(this.sessionId);
    this.closedResolve();
    this.notifySettledOnce();
  }

  private async sendBoundedSessionClose(): Promise<void> {
    await this.router.sendBoundedSessionClose(this.sessionId);
  }

  private notifySettledOnce(): void {
    if (this.settledNotified) return;
    this.settledNotified = true;
    this.router.notifySlotSettled(this.sessionId);
  }
}

/**
 * Multiplexed ACP v1 client router over a single warm `agy acp` stdio pipe.
 * Isolates per-session updates, permissions, model guards and cancellations so
 * a fault or cancel in one session never tears down sibling sessions.
 */
export class AntigravityAcpConnectionRouter {
  readonly softCancelDrainMs: number;
  readonly sessionCloseTimeoutMs: number;

  private readonly connection: ClientConnection;
  private initResponse?: InitializeResponse;
  private initPromise?: Promise<InitializeResponse>;
  private sessionNewTail: Promise<void> = Promise.resolve();
  private openingSessionBuffer?: Map<string, SessionUpdate[]>;
  private readonly slots = new Map<string, RouterSessionSlot>();
  private readonly retiredSessionIds = new Set<string>();
  private unsettledCount = 0;

  constructor(
    streams: AntigravityAcpStreams,
    private readonly options?: AntigravityAcpRouterOptions,
  ) {
    this.softCancelDrainMs = options?.softCancelDrainMs ?? DEFAULT_SOFT_CANCEL_DRAIN_MS;
    this.sessionCloseTimeoutMs = options?.sessionCloseTimeoutMs ?? DEFAULT_SESSION_CLOSE_TIMEOUT_MS;

    const app = client({ name: 'Closure Novel Studio' })
      .onRequest(methods.client.session.requestPermission, ({ params }) => {
        const slot = this.slots.get(params.sessionId);
        return slot
          ? slot.evaluatePermission(
              params as Parameters<RouterSessionSlot['evaluatePermission']>[0],
            )
          : pickDenyOutcome(params.options);
      })
      .onRequest('*', ({ method }) => {
        throw RequestError.methodNotFound(method);
      })
      .onNotification(methods.client.session.update, ({ params }) => {
        const slot = this.slots.get(params.sessionId);
        if (slot) return slot.handleUpdate(params.update);
        if (this.openingSessionBuffer && !this.retiredSessionIds.has(params.sessionId)) {
          let queue = this.openingSessionBuffer.get(params.sessionId);
          if (!queue) {
            if (this.openingSessionBuffer.size >= 64) return;
            queue = [];
            this.openingSessionBuffer.set(params.sessionId, queue);
          }
          if (queue.length < 256) queue.push(params.update);
        }
      });
    this.connection = app.connect(ndJsonStream(streams.output, streams.input));
  }

  get signal(): AbortSignal {
    return this.connection.signal;
  }
  get closed(): Promise<void> {
    return this.connection.closed;
  }
  get initialization(): InitializeResponse | undefined {
    return this.initResponse;
  }
  get activeSessionCount(): number {
    return this.unsettledCount;
  }

  async initialize(signal: AbortSignal): Promise<InitializeResponse> {
    signal.throwIfAborted();
    if (this.initResponse) return this.initResponse;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      const result = await this.connection.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: 'closure-novel-studio', version: '0.5.0' },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      );
      if (!isCompatibleAcpProtocolVersion(result.protocolVersion)) {
        const error = new Error('acp-spike-unsupported-protocol');
        this.close(error);
        throw error;
      }
      this.initResponse = result;
      return result;
    })();
    try {
      return await this.initPromise;
    } catch (error) {
      this.initPromise = undefined;
      throw error;
    }
  }

  async openSession(
    spec: AcpSessionOpenSpec,
    signal: AbortSignal,
  ): Promise<AcpMultiplexSessionHandle> {
    return this.openInternalSession(spec, signal);
  }

  private async withSessionOpenLock<T>(
    fn: (buffer: Map<string, SessionUpdate[]>) => Promise<T>,
  ): Promise<T> {
    let releaseLock!: () => void;
    const prev = this.sessionNewTail;
    this.sessionNewTail = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    await prev;
    const buffer = new Map<string, SessionUpdate[]>();
    this.openingSessionBuffer = buffer;
    try {
      return await fn(buffer);
    } finally {
      if (this.openingSessionBuffer === buffer) this.openingSessionBuffer = undefined;
      releaseLock();
    }
  }

  async openInternalSession(
    spec: AcpSessionOpenSpec,
    signal: AbortSignal,
  ): Promise<InternalSessionHandle> {
    signal.throwIfAborted();
    this.signal.throwIfAborted();
    if (!this.initResponse) throw new Error('acp-spike-session-state');
    return this.withSessionOpenLock(async (buffer) => {
      signal.throwIfAborted();
      this.signal.throwIfAborted();
      const rawNewSession = this.connection.agent.request(methods.agent.session.new, spec.request);
      void rawNewSession.catch(() => {});
      const combined = AbortSignal.any([signal, this.signal]);
      let onAbort!: () => void;
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () =>
          reject(combined.reason ?? new DOMException('ACP session open aborted', 'AbortError'));
        if (combined.aborted) onAbort();
        else combined.addEventListener('abort', onAbort, { once: true });
      });
      let session: Awaited<typeof rawNewSession>;
      try {
        session = await Promise.race([rawNewSession, aborted]);
      } catch (raceError) {
        if (combined.aborted) {
          void rawNewSession.then(
            (late) => {
              this.detachSlot(late.sessionId);
              void this.sendBoundedSessionClose(late.sessionId);
            },
            () => {},
          );
        }
        throw raceError;
      } finally {
        combined.removeEventListener('abort', onAbort);
      }
      const earlyUpdates = buffer.get(session.sessionId) ?? [];
      this.openingSessionBuffer = undefined;
      return this.registerSessionSlot(session, spec, signal, earlyUpdates);
    });
  }

  private async registerSessionSlot(
    session: NewSessionResponse,
    spec: AcpSessionOpenSpec,
    signal?: AbortSignal,
    earlyUpdates: readonly SessionUpdate[] = [],
  ): Promise<RouterSessionSlot> {
    this.retiredSessionIds.delete(session.sessionId);
    const slot = new RouterSessionSlot(this, session, spec);
    this.slots.set(session.sessionId, slot);
    this.unsettledCount++;
    this.options?.onSlotOpened?.(session.sessionId);
    for (const update of earlyUpdates) slot.handleUpdate(update);
    if (signal?.aborted) {
      await slot.retire(signal.reason);
      throw signal.reason;
    }
    return slot;
  }

  forkSession(
    sessionId: string,
    messageId?: string,
    options?: {
      readonly cwd?: string;
      readonly signal?: AbortSignal;
      readonly spec?: Omit<AcpSessionOpenSpec, 'request'>;
    },
  ): Promise<AcpMultiplexSessionHandle | null> {
    return this.forkInternalSession(sessionId, messageId, options);
  }

  async forkInternalSession(
    sessionId: string,
    messageId?: string,
    options?: Parameters<AntigravityAcpConnectionRouter['forkSession']>[2],
  ): Promise<InternalSessionHandle | null> {
    options?.signal?.throwIfAborted();
    this.signal.throwIfAborted();
    if (!this.initResponse) throw new Error('acp-spike-session-state');
    return this.withSessionOpenLock(async (buffer) => {
      options?.signal?.throwIfAborted();
      this.signal.throwIfAborted();
      const parent = this.slots.get(sessionId);
      const cwd = options?.cwd ?? parent?.spec.request.cwd ?? '';
      const combined = options?.signal
        ? AbortSignal.any([options.signal, this.signal])
        : this.signal;
      let raw: unknown;
      try {
        const params = {
          sessionId,
          cwd,
          ...(messageId !== undefined ? { messageId, cursorId: messageId } : {}),
        };
        raw = await this.requestRaw('session/fork', params, combined);
      } catch (error) {
        if (isMethodNotFoundError(error)) return null;
        throw error;
      }
      const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
      const forkedId = typeof rec?.sessionId === 'string' ? rec.sessionId.trim() : '';
      if (!forkedId) throw new Error('cli-acp-fork-response-invalid');
      if (this.slots.has(forkedId)) throw new Error('cli-acp-fork-session-collision');
      const [s, ps] = [options?.spec, parent?.spec];
      const baseSpec: AcpSessionOpenSpec = {
        request: ps?.request ?? { cwd, mcpServers: [] },
        onUpdate: s?.onUpdate ?? ps?.onUpdate ?? (() => {}),
        expectedMcpServerName: s?.expectedMcpServerName ?? ps?.expectedMcpServerName,
        isAllowedMcpTool: s?.isAllowedMcpTool ?? ps?.isAllowedMcpTool,
        onDisqualifiedToolCall: s?.onDisqualifiedToolCall ?? ps?.onDisqualifiedToolCall,
        onRetireStart: s?.onRetireStart ?? ps?.onRetireStart,
      };
      const cfg =
        rec?.configOptions === undefined && parent?.response.configOptions !== undefined
          ? { configOptions: parent.response.configOptions }
          : {};
      const forkedResponse = {
        ...(rec as unknown as NewSessionResponse),
        sessionId: forkedId,
        ...cfg,
      };
      const earlyUpdates = buffer.get(forkedId) ?? [];
      this.openingSessionBuffer = undefined;
      return this.registerSessionSlot(forkedResponse, baseSpec, options?.signal, earlyUpdates);
    });
  }

  async sendBoundedSessionClose(sessionId: string): Promise<void> {
    if (this.signal.aborted || !this.initResponse?.agentCapabilities?.sessionCapabilities?.close)
      return;
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new Error('cli-acp-session-close-timeout')),
      Math.max(1, this.sessionCloseTimeoutMs),
    );
    timer.unref?.();
    try {
      const sig = AbortSignal.any([timeout.signal, this.signal]);
      await this.requestCloseSession({ sessionId }, sig);
    } catch {
      // Best-effort cleanup on shared warm host.
    } finally {
      clearTimeout(timer);
    }
  }

  requestSetConfigOption(
    params: { sessionId: string; configId: string; value: string },
    signal: AbortSignal,
  ): Promise<{ configOptions: SessionConfigOption[] }> {
    const opts = { cancellationSignal: signal, stopWaitingOnCancel: true };
    return this.connection.agent.request(
      methods.agent.session.setConfigOption,
      params,
      opts,
    ) as Promise<{ configOptions: SessionConfigOption[] }>;
  }
  requestCloseSession(params: { sessionId: string }, signal: AbortSignal) {
    const opts = { cancellationSignal: signal, stopWaitingOnCancel: true };
    return this.connection.agent.request(methods.agent.session.close, params, opts);
  }
  requestRaw(method: string, params: Record<string, unknown>, signal: AbortSignal) {
    const opts = { cancellationSignal: signal, stopWaitingOnCancel: true };
    return this.connection.agent.request(method, params, opts);
  }
  requestPromptUnabandoned(params: {
    sessionId: string;
    prompt: ContentBlock[];
  }): Promise<PromptResponse> {
    return this.connection.agent.request(methods.agent.session.prompt, params);
  }
  async notifySessionCancel(sessionId: string): Promise<void> {
    if (!this.signal.aborted)
      await this.connection.agent.notify(methods.agent.session.cancel, { sessionId });
  }
  faultSlot(slot: RouterSessionSlot, error: unknown): void {
    slot.fail(error);
    if (this.options?.closeConnectionOnSlotFault) return this.connection.close(error);
    void slot.retire(error);
  }
  isolateSlotMutationError(slot: RouterSessionSlot, error: unknown): void {
    if (this.options?.closeConnectionOnSlotFault || this.signal.aborted) return;
    slot.fail(error);
    void slot.retire(error);
  }
  detachSlot(sessionId: string): void {
    this.slots.delete(sessionId);
    if (this.retiredSessionIds.size >= 1024) {
      const oldest = this.retiredSessionIds.values().next().value;
      if (oldest !== undefined) this.retiredSessionIds.delete(oldest);
    }
    this.retiredSessionIds.add(sessionId);
  }
  notifySlotSettled(sessionId: string): void {
    if (this.unsettledCount > 0) this.unsettledCount--;
    this.options?.onSlotSettled?.(sessionId);
  }
  close(reason?: unknown): void {
    for (const slot of this.slots.values())
      slot.fail(reason ?? new DOMException('ACP router closed', 'AbortError'));
    this.connection.close(reason);
  }
}

/** Single-session wrapper over AntigravityAcpConnectionRouter for standalone callers. */
export class AntigravityAcpClient {
  private readonly router: AntigravityAcpConnectionRouter;
  private initializedOnce = false;
  private handle?: InternalSessionHandle;

  constructor(
    streams: AntigravityAcpStreams,
    private readonly onUpdate: (update: SessionUpdate) => void,
    private readonly options?: AntigravityAcpClientOptions,
  ) {
    this.router = new AntigravityAcpConnectionRouter(streams, {
      closeConnectionOnSlotFault: true,
    });
  }

  get signal(): AbortSignal {
    return this.router.signal;
  }
  get closed(): Promise<void> {
    return this.router.closed;
  }
  get sessionId(): string | undefined {
    return this.handle?.sessionId;
  }
  get slashCommands(): ReadonlySet<string> {
    return this.handle?.slashCommands ?? DEFAULT_SLASH_COMMAND_SET;
  }
  async initialize(signal: AbortSignal): Promise<InitializeResponse> {
    signal.throwIfAborted();
    if (this.initializedOnce) throw new Error('acp-spike-already-initialized');
    this.initializedOnce = true;
    try {
      return await this.router.initialize(signal);
    } catch (error) {
      if (!this.router.initialization) this.initializedOnce = false;
      throw error;
    }
  }
  private makeClientSlotSpec() {
    return {
      onUpdate: this.onUpdate,
      expectedMcpServerName: 'novel-writing' as const,
      isAllowedMcpTool: this.options?.isAllowedMcpTool,
      onDisqualifiedToolCall: this.options?.onDisqualifiedToolCall,
    };
  }
  async newSession(request: NewSessionRequest, signal: AbortSignal): Promise<NewSessionResponse> {
    signal.throwIfAborted();
    if (!this.router.initialization || this.handle) throw new Error('acp-spike-session-state');
    const openSpec = { request, ...this.makeClientSlotSpec() };
    this.handle = await this.router.openInternalSession(openSpec, signal);
    return this.handle.response;
  }
  async forkSession(
    sessionId: string,
    messageId?: string,
    signal?: AbortSignal,
  ): Promise<NewSessionResponse | null> {
    signal?.throwIfAborted();
    if (!this.router.initialization) throw new Error('acp-spike-session-state');
    const spec = this.makeClientSlotSpec();
    const forked = await this.router.forkInternalSession(sessionId, messageId, { signal, spec });
    if (!forked) return null;
    const previous = this.handle;
    this.handle = forked;
    if (previous) await previous.retire();
    return forked.response;
  }
  async prompt(prompt: ContentBlock[], signal: AbortSignal): Promise<PromptResponse> {
    signal.throwIfAborted();
    if (!this.handle || this.handle.isBusy) throw new Error('acp-spike-prompt-state');
    return this.handle.prompt(prompt, signal);
  }
  async selectModel(modelId: string, signal: AbortSignal): Promise<AntigravityAcpModelSelection> {
    signal.throwIfAborted();
    if (!this.handle || this.handle.isBusy) throw new Error('acp-spike-session-state');
    return this.handle.selectModel(modelId, signal);
  }
  async cancel(): Promise<void> {
    if (this.handle?.isBusy && !this.signal.aborted) await this.handle.cancel();
  }
  async closeSession(signal: AbortSignal): Promise<void> {
    if (!this.handle || this.handle.isBusy) throw new Error('acp-spike-close-session-state');
    const active = this.handle;
    this.handle = undefined;
    await active.closeSessionStrict(signal);
  }
  close(reason?: unknown): void {
    this.router.close(reason);
  }
}
