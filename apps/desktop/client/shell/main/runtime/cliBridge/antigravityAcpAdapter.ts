import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import type { McpServer } from '@agentclientprotocol/sdk/unstable';
import { isPolicyRetryableError } from '@closure/model-protocols';
import * as rt from './antigravityAcpRetry';
import { cliObservedBudgetSchema } from '@closure/shared-contracts';
import type * as SC from '@closure/shared-contracts';
import type { AgyBridgeRegistry, BridgeSessionRecord } from '../../ipc/agyBridge';
import { resolveAntigravityExecutable } from './antigravityCatalog';
import { qualifyInstalledAntigravityAcp } from './antigravityAcpQualification';
import { discoverAntigravityAcpCatalog } from './antigravityAcpDiscovery';
import * as hp from './antigravityAcpHostPool';
import * as ln from './antigravityAcpLaunch';
import * as mcp from './antigravityAcpMcpHttp';
import { logAcpFailureDiagnostic } from './antigravityAcpDiagnostics';
import { deriveAgyVersionCapabilities } from './antigravityAcpBinaryContract';
import { readAgyAcpQuotaPolicy } from './antigravityAcpQuotaPolicy';
import * as sched from './antigravityAcpScheduler';
import * as sp from './antigravityAcpSessionPool';
import * as pb from './antigravityAcpPromptBuilder';
import * as hg from './antigravityAcpHangGuards';
import { resolveAcpColdWarmupPolicy } from './antigravityAcpSilentPatterns';
import * as tn from './antigravityAcpTurn';
import * as ah from './antigravityAcpAdapterHelpers';
import * as nl from './nativeExternalTurnLifecycleHelpers';
import { validatePreparedNativeRelease, type NativeReleasePhase } from './nativeReleaseGuard';

export { type AntigravityAcpDependencies } from './antigravityAcpRetry';
export { DEFAULT_ACP_RECENT_REFUSAL_TTL_MS } from './antigravityAcpSessionPool';
export {
  ACP_BOUNDARY_ENDED_CANCEL_REASON,
  ACP_SUPPLEMENT_RETIRE_REASON,
  AntigravityAcpBoundaryRetireError,
  DEFAULT_ACP_MAX_DRAFT_STREAM_RETRIES,
  isAcpBoundaryRetireError,
  type AntigravityAcpAdapterOptions,
  type AntigravityAcpResilienceTurnInputExt,
} from './antigravityAcpAdapterHelpers';

type OpenBridgeSessionHttp = (
  input: Parameters<AgyBridgeRegistry['openSession']>[0] & { transport?: 'pipe' | 'http' },
) => ReturnType<AgyBridgeRegistry['openSession']>;

/** Pure standard `agy` ACP adapter (OS Keyring, ephemeral isolation, warm-host pool & HTTP MCP). */
export function createAntigravityAcpAdapter(
  deps: ah.AntigravityAcpAdapterOptions,
): SC.CliProviderAdapter {
  const maxDraftRetries = Math.max(
    0,
    deps.maxDraftStreamRetries ?? ah.DEFAULT_ACP_MAX_DRAFT_STREAM_RETRIES,
  );
  const recentRefusalByAffinity = sp.createAcpRecentRefusalTracker(
    deps.recentRefusalTtlMs,
    deps.now,
  );
  type Active = {
    controller: AbortController;
    tools: readonly SC.PiNativeToolSpec[];
    exposedTools: readonly SC.PiNativeToolSpec[];
    rebuild: boolean;
    inFlight: number;
    terminalParkEligible: boolean;
    terminalParkArmed: boolean;
    turn?: ReturnType<typeof tn.createAntigravityAcpTurn>;
    process?: ln.AgyAcpProcess;
    record?: BridgeSessionRecord;
  };
  const active = new Map<string, Active>();
  const activeMcp = new Map<
    string,
    { onError: (e: unknown) => void; onValidation: (e: mcp.AcpMcpValidationFailureEvent) => void }
  >();
  let scopedPool: hp.AntigravityAcpHostPool | undefined;
  const qualify = async (
    executable: string,
    signal?: AbortSignal,
    capturedDigest?: string,
    modelVision?: boolean,
  ): Promise<SC.CliTurnQualification> => {
    const probed = await (deps.qualify?.(executable, signal) ??
      qualifyInstalledAntigravityAcp(executable, signal));
    const binaryKeys: string[] = [];
    if (modelVision === true && probed.toolIsolation === 'verified') {
      const canonical = await fs.realpath(executable).catch(() => executable);
      if (capturedDigest !== undefined)
        binaryKeys.push(hp.computeAcpBinaryKey(canonical, capturedDigest));
      const statId = await ah.resolveExecutableIdentityKey(canonical, signal);
      if (statId !== undefined) binaryKeys.push(hp.computeAcpBinaryKey(canonical, statId));
    }
    const ver =
      probed.executableVersion !== undefined ? { executableVersion: probed.executableVersion } : {};
    return {
      ...ah.ACP_ADAPTER_CAPABILITIES,
      toolIsolation: probed.toolIsolation,
      ...ver,
      executableArtifacts: [executable],
      ...ah.resolveImageCapabilities(modelVision, probed.toolIsolation, binaryKeys),
    };
  };
  const adapter: SC.CliProviderAdapter = {
    protocol: 'antigravity-cli',
    capabilities: ah.ACP_ADAPTER_CAPABILITIES,
    async resolveExecutable(input, signal) {
      signal?.throwIfAborted();
      const executable = await resolveAntigravityExecutable(input.executable);
      signal?.throwIfAborted();
      if (!executable) throw new Error('cli-native-executable-unavailable');
      return executable;
    },
    qualifyTurn: async (input, signal) =>
      qualify(
        await adapter.resolveExecutable!(input, signal),
        signal,
        undefined,
        input.modelVision,
      ),
    discover: (input, signal) =>
      discoverAntigravityAcpCatalog(
        input,
        deps.qualify ?? qualifyInstalledAntigravityAcp,
        signal,
        deps.prepareLaunch ? { prepareLaunch: deps.prepareLaunch } : {},
      ),
    async prepareTurn(input, signal) {
      const selected = { ...input };
      const executable = await adapter.resolveExecutable!(selected, signal);
      const launch = await (deps.prepareLaunch ?? ln.prepareAgyAcpLaunch)(executable, signal);
      try {
        const qualification = Object.freeze(
          await qualify(executable, signal, launch.sourceDigest, selected.modelVision),
        );
        await launch.assertCurrent(signal);
        const controller = new AbortController();
        let consumed = false;
        let closed = false;
        let failed = false;
        let running: Promise<SC.CliTurnCompletion> | undefined;
        let closing: Promise<void> | undefined;
        const assertCurrent = async (extra: AbortSignal) => {
          if (closed || failed) throw new Error('cli-acp-prepared-turn-closed');
          signal?.throwIfAborted();
          extra.throwIfAborted();
          controller.signal.throwIfAborted();
          await launch.assertCurrent(extra);
          extra.throwIfAborted();
          controller.signal.throwIfAborted();
        };
        const prepared: SC.CliPreparedTurn = {
          qualification,
          assertCurrent,
          run(value, callbacks) {
            if (closed) return Promise.reject(new Error('cli-acp-prepared-turn-closed'));
            if (consumed) return Promise.reject(new Error('cli-native-prepared-turn-consumed'));
            consumed = true;
            let boundaryRetired =
              value.signal.aborted && ah.isAcpBoundaryRetireError(value.signal.reason);
            const onValueAbort = () =>
              void (ah.isAcpBoundaryRetireError(value.signal.reason) && (boundaryRetired = true));
            if (!boundaryRetired)
              value.signal.addEventListener('abort', onValueAbort, { once: true });
            const currentSignal = AbortSignal.any([
              value.signal,
              controller.signal,
              ...(signal ? [signal] : []),
            ]);
            running = (async () => {
              try {
                const execMismatch =
                  value.executable !== executable &&
                  (value.executable !== selected.executable ||
                    (await adapter.resolveExecutable!(value, currentSignal)) !== executable);
                if (
                  value.protocol !== selected.protocol ||
                  value.modelId !== selected.modelId ||
                  value.configRef !== selected.configRef ||
                  execMismatch
                )
                  throw new Error('cli-native-prepared-target-mismatch');
                if (qualification.toolIsolation !== 'verified')
                  throw new Error('cli-tool-isolation-qualification-required');
                if (!value.nativeReference?.attemptId)
                  throw new Error('cli-native-launch-native-proof-required');
                cliObservedBudgetSchema.parse(value.budget);
                if (value.mode === 'text-only' && value.tools.length)
                  throw new Error('cli-native-text-grant-not-empty');
                if (!callbacks.onInputMediaAccess)
                  throw new Error('cli-native-continuation-gate-unavailable');
                await assertCurrent(currentSignal);
                const validate = (phase: NativeReleasePhase) =>
                  validatePreparedNativeRelease(
                    prepared,
                    value,
                    callbacks,
                    () => Promise.reject(new Error('cli-native-launch-native-proof-required')),
                    phase,
                  );
                let turnTerminalParked = false;
                const result = await run(
                  { ...value, signal: currentSignal },
                  callbacks,
                  launch,
                  qualification,
                  validate,
                  () => void (turnTerminalParked = true),
                );
                if (!turnTerminalParked) await assertCurrent(currentSignal);
                else if (closed || currentSignal.aborted)
                  throw new Error('cli-acp-prepared-turn-closed');
                return result;
              } finally {
                value.signal.removeEventListener('abort', onValueAbort);
              }
            })().catch(async (error: unknown) => {
              const preserveAnchor =
                error instanceof tn.AntigravityAcpContextResetError ||
                error instanceof tn.AntigravityAcpInputTransferError ||
                nl.shouldPreserveAcpPreparedAnchor(
                  closed,
                  controller.signal.aborted,
                  signal?.aborted === true,
                  boundaryRetired,
                  value.signal,
                  error,
                );
              failed = !preserveAnchor;
              try {
                if (!preserveAnchor) await launch.close();
              } catch (cleanup) {
                failed = true;
                if (error instanceof Error) Object.assign(error, { cleanupFailure: cleanup });
              }
              throw error;
            });
            return running;
          },
          close() {
            if (closing) return closing;
            closed = true;
            controller.abort(new DOMException('ACP prepared owner closed', 'AbortError'));
            return (closing = (async () => {
              await running?.catch(() => {});
              await launch.close();
            })());
          },
        };
        return prepared;
      } catch (error) {
        throw await nl.closeAndAttachCleanupFailure(() => launch.close(), 'cleanupFailure', error);
      }
    },
    async runTurn(input, callbacks) {
      const executable = await adapter.resolveExecutable!(input, input.signal);
      const prepared = await adapter.prepareTurn!(
        {
          protocol: input.protocol,
          executable,
          configRef: input.configRef,
          modelId: input.modelId,
        },
        input.signal,
      );
      let result: SC.CliTurnCompletion | undefined;
      let failure: unknown;
      try {
        result = await prepared.run({ ...input, executable }, callbacks);
      } catch (error) {
        failure = error;
      }
      try {
        await prepared.close();
      } catch (error) {
        failure ??= error;
      }
      if (failure) throw failure;
      return result!;
    },
    refreshTools(sessionId, tools) {
      const current = active.get(sessionId);
      if (!current || sp.areAcpToolFacesEqual(current.tools, tools)) return;
      const nextTools = structuredClone(tools);
      if (
        sp.areAcpToolFacesEqual(current.exposedTools, nextTools) ||
        sp.isSafeNonSecurityToolShrink(current.exposedTools, nextTools)
      ) {
        current.tools = nextTools;
        current.turn?.updateAllowedTools(nextTools);
        return;
      }
      current.tools = nextTools;
      current.rebuild = true;
      if (!current.inFlight)
        current.controller.abort(new Error('cli-acp-tool-face-changed-outside-boundary'));
    },
    async cancel(sessionId, cancelReason) {
      const current = active.get(sessionId);
      if (!current) return;
      const reason = nl.isAcpCancelBoundaryRetireReason(cancelReason)
        ? new ah.AntigravityAcpBoundaryRetireError(cancelReason)
        : new DOMException('ACP native turn cancelled', 'AbortError');
      current.controller.abort(reason);
      current.record?.abortController.abort(reason);
      await current.process?.close();
    },
  };

  async function run(
    input: SC.CliTurnInput,
    callbacks: SC.CliTurnCallbacks,
    launch: ln.PreparedAgyAcpLaunch,
    qualification: SC.CliTurnQualification,
    validate: (phase: NativeReleasePhase) => Promise<void>,
    onTerminalParked?: () => void,
  ): Promise<SC.CliTurnCompletion> {
    if (active.has(input.sessionId)) throw new Error('cli-native-session-busy');
    const registry = deps.registry();
    if (!registry) throw new Error('cli-native-bridge-unavailable');
    const current: Active = {
      controller: new AbortController(),
      tools: structuredClone(input.tools),
      exposedTools: structuredClone(input.tools),
      rebuild: false,
      inFlight: 0,
      terminalParkEligible: false,
      terminalParkArmed: false,
    };
    active.set(input.sessionId, current);
    const outerSignal = AbortSignal.any([input.signal, current.controller.signal]);
    const isRetireOrPark = (error: unknown): boolean =>
      tn.isAcpTerminalParkError(error) ||
      ah.isAcpBoundaryRetireError(error) ||
      (outerSignal.aborted && ah.isAcpBoundaryRetireError(outerSignal.reason));
    const isControlBoundary = (error: unknown): boolean =>
      error instanceof tn.AntigravityAcpContextResetError ||
      error instanceof tn.AntigravityAcpInputTransferError ||
      isRetireOrPark(error);
    const messages: SC.CliGenerationMessage[] = structuredClone([...input.messages]);
    const affinityKey = sp.buildAcpSessionAffinityKey(input);
    const compactionTurn = ah.isCompactionSummaryTurn(input);
    const canonicalExecutable = await fs.realpath(launch.executable).catch(() => launch.executable);
    const fallbackBinaryKey = hp.computeAcpBinaryKey(canonicalExecutable, launch.sourceDigest);
    const accountScopeKey = input.configRef?.trim() || 'agy-os-keyring';

    try {
      const hostPool =
        deps.hostPool ??
        (deps.prepareLaunch || deps.homeRoot
          ? (scopedPool ??= hp.createAntigravityAcpHostPool({
              prepareLaunch: deps.prepareLaunch,
            }))
          : hp.getSharedAntigravityAcpHostPool());
      const payloadSpec = {
        system: input.system,
        structured: input.generation?.outputSchema !== undefined,
        closureTools: input.mode === 'closure-tools',
      };
      pb.preflightAcpTurnIfCold({
        spec: payloadSpec,
        messages,
        skipForWarmReuse:
          affinityKey !== null &&
          !compactionTurn &&
          input.generation?.outputSchema === undefined &&
          hg.hasParkedWarmSessionAffinity(hostPool, affinityKey),
      });
      const classification = sched.classifyAcpTurnPriority(input);
      const gate =
        typeof deps.concurrencyGate === 'function'
          ? deps.concurrencyGate(accountScopeKey)
          : (deps.concurrencyGate ?? sched.getAcpConcurrencyGateForAccount(accountScopeKey));
      const extInput = input as SC.CliTurnInput & ah.AntigravityAcpResilienceTurnInputExt;
      const ephemeralAgentSystemOverlay =
        extInput.ephemeralAgentSystemOverlay ?? deps.resolveEphemeralAgentOverlay?.(input);
      const explicitWarmupPolicy =
        extInput.warmupProbePolicy ?? deps.resolveWarmupProbePolicy?.(input);
      const refusalTrackingKey = affinityKey ?? input.sessionId;
      let effectiveModelId = input.modelId,
        refusalDowngradeActive = false,
        hasCommittedToolSideEffects = false,
        draftStreamRetriesUsed = 0,
        warmHostSupported = true,
        resumedFromHumanWait = false,
        compactionAttemptEmittedDelta = false,
        pendingDraftToDiscard = false;
      let slotLease: sched.AcpSlotLease | null = null,
        warmLease: hp.WarmAcpHostLease | null = null;
      let priorEpochsUsage: SC.GenerationUsage | undefined;
      const evictAffinity = (reason: string) =>
        warmLease && affinityKey !== null
          ? hg.evictParkedWarmSession(
              hostPool,
              warmLease.sessionPool,
              affinityKey,
              new Error(reason),
            )
          : Promise.resolve();
      const releaseLeases = () => {
        (warmLease as hp.WarmAcpHostLease | null)?.release();
        slotLease?.release();
        warmLease = slotLease = null;
      };
      const discardDraft = () => {
        pendingDraftToDiscard = false;
        (callbacks as { readonly onAttemptDiscarded?: () => void }).onAttemptDiscarded?.();
      };
      const executeAttempt: Parameters<
        typeof rt.runAcpTurnWithPolicyRetry<SC.CliTurnCompletion>
      >[3] = async (retryCtx) => {
        if (retryCtx.attempt > 1) {
          messages.splice(0, messages.length, ...structuredClone([...input.messages]));
          await evictAffinity('cli-acp-retry-evict-damaged-session');
          if (compactionTurn && compactionAttemptEmittedDelta) {
            compactionAttemptEmittedDelta = false;
            discardDraft();
          }
        }
        let attemptStartedAtMs = Date.now();
        let epochRetryCount = 0;
        try {
          for (let epoch = 0; ; ) {
            let epochEmittedOutput = false,
              epochSawToolCall = false,
              warmedUpInEpoch = false;
            let epochReportedUsage: SC.GenerationUsage | undefined;
            const usageEventId = (id: string) =>
              retryCtx.attempt > 1 || epochRetryCount > 0 || effectiveModelId !== input.modelId
                ? `${id}:a${retryCtx.attempt}:r${epochRetryCount}:${effectiveModelId}`
                : id;
            current.rebuild = false;
            const signal = AbortSignal.any([input.signal, current.controller.signal]);
            const assertLeaseAlive = async (checkPark = true) => {
              signal.throwIfAborted();
              if (checkPark && current.terminalParkArmed)
                throw new Error('cli-acp-after-terminal-park');
              if (warmLease) await warmLease.assertCurrent(signal);
            };
            const assertRelease = async (phase: NativeReleasePhase = 'current') => {
              await assertLeaseAlive();
              await validate(phase);
              signal.throwIfAborted();
              if (current.rebuild && !current.inFlight)
                throw new ah.RebuildAcpSession('cli-acp-rebuild-after-native-commit');
            };
            const mcpGuard = ah.createAcpEpochMcpGuard({
              signal,
              isInFlight: () => current.inFlight > 0,
              isTerminalParked: () => current.terminalParkArmed,
              assertLeaseAlive,
              assertRelease,
            });
            await assertRelease();
            if (!slotLease) {
              slotLease = await rt.acquireAcpSlotWithPhase(gate, classification, signal, callbacks);
              attemptStartedAtMs = Date.now();
            }
            if (!warmLease && warmHostSupported) {
              const quotaSaver = (deps.readQuotaPolicy ?? readAgyAcpQuotaPolicy)().quotaSaver;
              const ov = ephemeralAgentSystemOverlay ? { ephemeralAgentSystemOverlay } : {};
              warmLease = await hostPool.acquire({
                executable: launch.executable,
                sourceDigest: launch.sourceDigest,
                executableVersion: qualification.executableVersion,
                configRef: input.configRef,
                homeRoot: deps.homeRoot,
                quotaSaver,
                ...ov,
                signal,
              });
              if (!warmLease) warmHostSupported = false;
              else if (compactionTurn) await evictAffinity('cli-acp-session-compaction-turn');
            }
            const shouldPaceLaunch = epoch === 0 || resumedFromHumanWait;
            resumedFromHumanWait = false;
            const binaryKey = warmLease?.binaryKey ?? fallbackBinaryKey;
            const eligibleForReuse = Boolean(
              warmLease &&
                affinityKey &&
                !compactionTurn &&
                input.generation?.outputSchema === undefined,
            );
            const signatureBase = {
              modelId: effectiveModelId,
              thinking: input.thinking,
              generationThinking: input.generation?.thinking,
              system: input.system,
              mode: input.mode,
              outputSchema: input.generation?.outputSchema,
              jsonCompletionAllowance: input.jsonCompletionAllowance,
              markdownOutputAllocation: input.markdownOutputAllocation,
              cwd: warmLease?.warmHome ?? '',
            };
            const baseConfigSignature = warmLease
              ? sp.computeAcpSessionBaseConfigSignature(signatureBase)
              : '';
            const configSignature = warmLease
              ? sp.computeAcpSessionConfigSignature({
                  ...signatureBase,
                  tools: current.tools,
                })
              : '';
            const epochBaseMessages: SC.CliGenerationMessage[] = [...messages];
            let checkedOut: sp.CheckedOutAcpSession | null = null;
            if (
              warmLease &&
              epoch === 0 &&
              retryCtx.attempt === 1 &&
              !refusalDowngradeActive &&
              eligibleForReuse
            ) {
              hg.clearParkedWarmSessionAffinity(hostPool, affinityKey!);
              checkedOut = await warmLease.sessionPool.checkout({
                projectPath: input.projectPath,
                nativeReference: input.nativeReference,
                configSignature,
                baseConfigSignature,
                tools: current.tools,
                messages: epochBaseMessages,
              });
              if (checkedOut) {
                const reason = !registry.getSession(checkedOut.bridgeId)
                  ? 'cli-acp-bridge-record-missing'
                  : !pb.isAcpContinuationTransferable(payloadSpec, checkedOut.suffixMessages)
                    ? 'cli-acp-continuation-exceeds-transfer-limit'
                    : undefined;
                if (reason) {
                  await checkedOut.cleanup(new Error(reason));
                  checkedOut = null;
                }
              }
            }
            const epochExposedTools = structuredClone(
              checkedOut?.exposedTools ? [...checkedOut.exposedTools] : current.tools,
            );
            current.exposedTools = epochExposedTools;
            current.terminalParkEligible = eligibleForReuse;
            current.terminalParkArmed = false;
            const face = ah.faceOf(epochExposedTools);
            if (input.generation?.outputSchema !== undefined)
              face.push({
                name: 'finish',
                description:
                  'Terminate with the final requested structured result. No project effect.',
                inputSchema: {
                  type: 'object',
                  properties: { closureResult: input.generation.outputSchema },
                  required: ['closureResult'],
                  additionalProperties: false,
                },
              });
            const bridgeId = checkedOut?.bridgeId ?? `acp-${input.sessionId}-${randomUUID()}`;
            if (!checkedOut) {
              (registry.openSession as OpenBridgeSessionHttp)({
                sessionId: bridgeId,
                projectDir: input.projectPath,
                permissionMode: 'suggest',
                face,
                transport: 'http',
              });
            }
            const record = registry.getSession(bridgeId)!;
            if (!checkedOut) record.nativeOnly = true;
            const revokeBridgeSession =
              checkedOut?.revokeBridgeSession ??
              (() => {
                activeMcp.delete(bridgeId);
                record.nativeDispatch = undefined;
                registry.revokeSession(bridgeId);
              });
            current.record = record;
            let turn: ReturnType<typeof tn.createAntigravityAcpTurn> | undefined,
              completion: tn.AntigravityAcpTurnResult | undefined,
              epochFailure: unknown,
              singleSessionLogDir: string | undefined;
            let mcpHttp: mcp.AntigravityAcpMcpHttpServer | sp.PoolableAcpMcpHttp | undefined =
              checkedOut?.mcpHttp;
            let expectedMcpServerName: string | null = checkedOut?.expectedMcpServerName ?? null,
              sessionKeptAlive = false;
            record.nativeDispatch = (...args) => {
              hasCommittedToolSideEffects = epochSawToolCall = epochEmittedOutput = true;
              retryCtx.markChunkEmitted();
              return turn
                ? turn.nativeDispatch(...args)
                : Promise.reject(new Error('cli-acp-not-ready'));
            };
            activeMcp.set(bridgeId, {
              onError: (error) => {
                if (!tn.isAcpHumanWaitYieldAbortError(error))
                  turn ? turn.close(error) : current.controller.abort(error);
              },
              onValidation: (e) => turn?.recordMcpValidationFailure(e),
            });
            const observed: SC.CliTurnCallbacks = {
              ...callbacks,
              onDelta(field, text) {
                if (field === 'text' && text.length > 0) {
                  if (compactionTurn) compactionAttemptEmittedDelta = true;
                  else {
                    epochEmittedOutput = pendingDraftToDiscard = true;
                    if (hasCommittedToolSideEffects || draftStreamRetriesUsed >= maxDraftRetries)
                      retryCtx.markChunkEmitted();
                  }
                }
                callbacks.onDelta(field, text);
              },
              onUsage(usage, id) {
                epochReportedUsage = usage;
                const cumulative = tn.addAcpUsage(priorEpochsUsage, usage);
                if (cumulative) callbacks.onUsage(cumulative, usageEventId(id));
              },
              async onAssistant(batch) {
                if (batch.toolCalls.length > 0) {
                  hasCommittedToolSideEffects = epochSawToolCall = epochEmittedOutput = true;
                  retryCtx.markChunkEmitted();
                } else if (!compactionTurn && batch.text.length > 0)
                  epochEmittedOutput = pendingDraftToDiscard = true;
                current.inFlight++;
                const isYieldedBatch = batch.toolCalls.some((c) =>
                  tn.ACP_HUMAN_WAIT_YIELD_TOOL_NAMES.has(c.name),
                );
                const exitLeaseWait =
                  !isYieldedBatch && slotLease ? slotLease.enterToolWait() : () => {};
                const exitProjectWait = sched.enterAcpParentToolWait(
                  input.projectPath,
                  input.sessionId,
                  classification.depth,
                );
                try {
                  await mcpGuard.waitIngressBeforeTool();
                  const toolsForBatch = current.tools;
                  const replies = await sched.ACP_TOOL_EXECUTION_ALS.run(
                    {
                      parentSessionId: input.sessionId,
                      parentConversationId: input.sessionId,
                      projectPath: input.projectPath,
                      configKey: accountScopeKey,
                      depth: classification.depth + 1,
                    },
                    () => callbacks.onAssistant(batch),
                  );
                  const batchStart = messages.length;
                  pb.appendAcpAssistantBatchMessages(messages, batch, toolsForBatch, replies);
                  if (
                    !current.terminalParkArmed &&
                    pb.validateAcpPostAssistantPayload({
                      spec: payloadSpec,
                      needsFullCheck: current.rebuild || isYieldedBatch,
                      messages,
                      batchStart,
                      allowChunked: true,
                    })
                  )
                    current.rebuild = true;
                  return replies;
                } finally {
                  exitProjectWait();
                  exitLeaseWait();
                  current.inFlight--;
                }
              },
            };
            rt.forwardRunPhaseCallback(observed, callbacks);
            try {
              let sessionMcpServers: McpServer[] = [];
              const mcpBinding: mcp.AntigravityAcpMcpTurnBinding = {
                dispatch: mcpGuard.wrapDispatch((...args) => record.nativeDispatch!(...args)),
                assertIngress: mcpGuard.assertIngress,
                assertCurrent: assertRelease,
                assertPostDispatch: mcpGuard.assertPostDispatch,
                onValidationFailure: (e) => activeMcp.get(bridgeId)?.onValidation(e),
              };
              if (checkedOut) mcpHttp?.rebindTurn(mcpBinding);
              else if (face.length > 0) {
                expectedMcpServerName = warmLease
                  ? `novel_writing_${randomBytes(4).toString('hex')}`
                  : 'novel-writing';
                const createdMcpHttp = await mcp.createAntigravityAcpMcpHttp({
                  tools: face,
                  token: record.token,
                  serverName: expectedMcpServerName,
                  ...mcpBinding,
                  assertCurrent: assertRelease,
                  onError: (error) => activeMcp.get(bridgeId)?.onError(error),
                });
                mcpHttp = createdMcpHttp;
                sessionMcpServers = [createdMcpHttp.toAcpMcpServerHttp(expectedMcpServerName)];
              }
              if (!warmLease) {
                launch.configure(
                  signal,
                  Date.now() + ah.SINGLE_SESSION_EXECUTION_HORIZON_MS,
                  assertRelease,
                );
                current.process = await launch.start({
                  rootDir: deps.homeRoot,
                  purpose: 'single-session',
                  quotaSaver: (deps.readQuotaPolicy ?? readAgyAcpQuotaPolicy)().quotaSaver,
                  ...(ephemeralAgentSystemOverlay ? { ephemeralAgentSystemOverlay } : {}),
                });
                singleSessionLogDir = current.process.workspace?.runDir;
              }
              turn = tn.createAntigravityAcpTurn({
                ...(warmLease
                  ? {
                      router: warmLease.router,
                      expectedMcpServerName,
                      onSessionRetireStart: checkedOut ? undefined : () => mcpHttp?.abortPending(),
                      profileMcp: false,
                      cwd: warmLease.warmHome,
                      reusedSession: checkedOut ?? undefined,
                      keepAliveSessionOnSuccess: eligibleForReuse,
                      allowChunkedSeedReplay: !checkedOut,
                    }
                  : {
                      streams: current.process!.streams,
                      profileMcp: sessionMcpServers.length === 0,
                      cwd: current.process!.workspace?.cwdDir ?? input.projectPath,
                      allowChunkedSeedReplay: true,
                    }),
                beforePrompt: shouldPaceLaunch
                  ? (pacerSig: AbortSignal) => gate.acquireLaunchWindow(pacerSig)
                  : undefined,
                callbacks: observed,
                assertCurrent: assertRelease,
                afterDispatchResolved: mcpGuard.waitPostDispatch,
                selectModel: true,
                supportsEagerMcpMeta: deriveAgyVersionCapabilities(qualification.executableVersion)
                  .supportsEagerMcpMeta,
                epoch,
                yieldOnHumanWaitTools: tn.ACP_HUMAN_WAIT_YIELD_TOOL_NAMES,
                prePromptRpcTimeoutMs: deps.prePromptRpcTimeoutMs,
                terminalParkTimeoutMs: deps.terminalParkTimeoutMs,
                warmupProbePolicy: !checkedOut
                  ? resolveAcpColdWarmupPolicy({
                      compactionTurn,
                      hasOutputSchema: input.generation?.outputSchema !== undefined,
                      explicitPolicy: explicitWarmupPolicy,
                      refusalDowngradeActive,
                      hasRecentRefusal: recentRefusalByAffinity.has(refusalTrackingKey),
                      refusalRiskHint: extInput.refusalRiskHint,
                    })
                  : undefined,
                onWarmupCompleted: () => void (warmedUpInEpoch = true),
                onAttemptDiscarded: () =>
                  void (compactionAttemptEmittedDelta = pendingDraftToDiscard = false),
                onImageCapabilityUnsupported: () => hp.markImageCapabilityUnsupported(binaryKey),
                input: {
                  ...input,
                  modelId: effectiveModelId,
                  signal,
                  messages,
                  tools: current.tools,
                },
              });
              current.turn = turn;
              deps.observeBridge?.(record);
              try {
                completion = await turn.run(sessionMcpServers);
              } catch (error) {
                if (!(error instanceof ah.RebuildAcpSession) || !current.rebuild || signal.aborted)
                  throw error;
              }
              let refusalQuarantined = false;
              const checkRefusal =
                !epochSawToolCall &&
                !hasCommittedToolSideEffects &&
                !compactionTurn &&
                input.generation?.outputSchema === undefined;
              if (completion && checkRefusal && tn.isAcpRefusalResponseText(completion.text)) {
                recentRefusalByAffinity.record(refusalTrackingKey);
                if (tn.resolveLowerThoughtLevelModelId(effectiveModelId) !== undefined)
                  throw new tn.AntigravityAcpRefusalError(effectiveModelId);
                refusalQuarantined = true;
              }
              const kept = completion?.keptAliveSession;
              const allowPark =
                eligibleForReuse && !refusalQuarantined && !current.rebuild && !signal.aborted;
              if (warmLease && kept && allowPark) {
                activeMcp.delete(bridgeId);
                record.nativeDispatch = current.record = undefined;
                const configSignature = sp.computeAcpSessionConfigSignature({
                  ...signatureBase,
                  tools: epochExposedTools,
                });
                const occ =
                  kept.lastOccupancy !== undefined ? { lastOccupancy: kept.lastOccupancy } : {};
                const wup = warmedUpInEpoch || checkedOut?.warmedUp ? { warmedUp: true } : {};
                const parked = await warmLease.sessionPool.park({
                  projectPath: input.projectPath,
                  nativeReference: input.nativeReference,
                  configSignature,
                  baseConfigSignature,
                  exposedTools: epochExposedTools,
                  handle: kept.handle,
                  mcpHttp,
                  expectedMcpServerName,
                  bridgeId,
                  revokeBridgeSession,
                  committedMessages: [...epochBaseMessages, ...kept.turnCommittedMessages],
                  ...occ,
                  ...wup,
                });
                if (parked && affinityKey !== null)
                  hg.recordParkedWarmSessionAffinity(hostPool, affinityKey);
                sessionKeptAlive = true;
              }
            } catch (error) {
              epochFailure = error;
            } finally {
              mcpGuard.flushPost();
              current.turn = undefined;
              current.terminalParkEligible = false;
              if (!sessionKeptAlive) {
                activeMcp.delete(bridgeId);
                try {
                  mcpHttp?.rebindTurn(null);
                } catch {}
                turn?.close(epochFailure);
                if (checkedOut) await checkedOut.cleanup(epochFailure);
                else if (completion?.keptAliveSession) {
                  const clean = sp.createAcpSessionCleanup({
                    handle: completion.keptAliveSession.handle,
                    mcpHttp,
                    expectedMcpServerName,
                    bridgeId,
                    revokeBridgeSession,
                  });
                  await clean(epochFailure);
                }
                if (epochFailure !== undefined && !isControlBoundary(epochFailure)) {
                  await logAcpFailureDiagnostic({
                    homeDir: warmLease?.warmHome ?? singleSessionLogDir,
                    error: epochFailure,
                    stage: 'turn-run',
                    mode: warmLease ? 'warm-host' : 'single-session',
                    sessionId: input.sessionId,
                    epoch,
                  }).catch(() => {});
                }
                const closeErr = (
                  fn: () => Promise<void> | undefined,
                  key: 'cleanupFailure' | 'mcpCleanupFailure',
                ) =>
                  nl.closeAndAttachCleanupFailure(
                    () => fn() ?? Promise.resolve(),
                    key,
                    epochFailure,
                  );
                epochFailure = await closeErr(() => current.process?.close(), 'cleanupFailure');
                if (!checkedOut) {
                  epochFailure = await closeErr(() => mcpHttp?.close(), 'mcpCleanupFailure');
                  revokeBridgeSession();
                }
              }
              current.process = current.record = undefined;
            }
            if (epochFailure) {
              priorEpochsUsage = tn.addAcpUsage(
                priorEpochsUsage,
                epochReportedUsage ?? completion?.usage,
              );
              if (warmLease && hg.isAcpPrePromptRpcTimeoutError(epochFailure)) {
                await warmLease.evict(epochFailure).catch(() => {});
                warmLease.release();
                warmLease = null;
              }
              if (
                epoch > 0 &&
                !compactionTurn &&
                !epochEmittedOutput &&
                !outerSignal.aborted &&
                !isControlBoundary(epochFailure)
              ) {
                await evictAffinity('cli-acp-epoch-retry-evict-damaged-session').catch(() => {});
                slotLease?.release();
                slotLease = null;
                if (
                  await hg.waitForAcpEpochRetry({
                    error: epochFailure,
                    retryIndex: epochRetryCount + 1,
                    delaysMs: deps.retryDelaysMs,
                    sleep: deps.retrySleep,
                    signal: outerSignal,
                    modelId: effectiveModelId,
                    protocol: input.protocol,
                    onRetry: callbacks.onRetry,
                  })
                ) {
                  epochRetryCount += 1;
                  continue;
                }
              }
              throw epochFailure;
            }
            if (completion?.yieldedHumanWait) {
              priorEpochsUsage = tn.addAcpUsage(
                priorEpochsUsage,
                epochReportedUsage ?? completion.usage,
              );
              if (completion.usage && !epochReportedUsage && priorEpochsUsage)
                callbacks.onUsage(
                  priorEpochsUsage,
                  usageEventId(`${input.requestId}:epoch:${epoch}:acp:yielded`),
                );
              const yielded = completion.yieldedHumanWait;
              releaseLeases();
              current.inFlight++;
              try {
                const replies = await ah.waitForAbortable(yielded.repliesPromise, signal);
                signal.throwIfAborted();
                if (
                  replies.length !== yielded.batch.toolCalls.length ||
                  yielded.batch.toolCalls.some((c, i) => replies[i]?.id !== c.id)
                )
                  throw new Error('cli-native-tool-reply-mismatch');
                await validate('continuation');
                signal.throwIfAborted();
              } finally {
                current.inFlight--;
              }
              resumedFromHumanWait = true;
              epoch += 1;
              epochRetryCount = 0;
              continue;
            }
            if (completion) {
              gate.recordSuccess(Date.now() - attemptStartedAtMs);
              if (completion.terminalParked === true) onTerminalParked?.();
              const {
                keptAliveSession: _a,
                yieldedHumanWait: _b,
                terminalParked: _c,
                ...pub
              } = completion;
              const totalUsage = tn.addAcpUsage(priorEpochsUsage, pub.usage ?? epochReportedUsage);
              return totalUsage ? { ...pub, usage: totalUsage } : pub;
            }
            priorEpochsUsage = tn.addAcpUsage(priorEpochsUsage, epochReportedUsage);
            epoch += 1;
            epochRetryCount = 0;
          }
        } catch (attemptError) {
          rt.recordAcpAttemptRiskFailure(gate, attemptError, isRetireOrPark(attemptError));
          if (pendingDraftToDiscard && !hasCommittedToolSideEffects) {
            const retryable =
              !outerSignal.aborted &&
              !isControlBoundary(attemptError) &&
              !tn.isThoughtLevelDowngradeTrigger(attemptError) &&
              (isPolicyRetryableError(attemptError) || hg.isRetryableAcpSilentError(attemptError));
            if (retryable && draftStreamRetriesUsed < maxDraftRetries) {
              draftStreamRetriesUsed += 1;
              discardDraft();
            } else retryCtx.markChunkEmitted();
          }
          throw attemptError;
        } finally {
          slotLease?.release();
          slotLease = null;
        }
      };
      try {
        for (;;) {
          try {
            const retryOpts = {
              signal: outerSignal,
              delaysMs: deps.retryDelaysMs,
              sleep: deps.retrySleep,
            };
            return await rt.runAcpTurnWithPolicyRetry(
              { modelId: effectiveModelId, protocol: input.protocol },
              callbacks,
              retryOpts,
              executeAttempt,
            );
          } catch (err) {
            const canDowngrade =
              !hasCommittedToolSideEffects &&
              !outerSignal.aborted &&
              tn.isThoughtLevelDowngradeTrigger(err);
            if (canDowngrade) {
              recentRefusalByAffinity.record(refusalTrackingKey);
              const lowerModelId = tn.resolveLowerThoughtLevelModelId(effectiveModelId);
              if (lowerModelId !== undefined) {
                await evictAffinity('cli-acp-thought-downgrade-evict').catch(() => {});
                if (pendingDraftToDiscard) discardDraft();
                messages.splice(0, messages.length, ...structuredClone([...input.messages]));
                effectiveModelId = lowerModelId;
                refusalDowngradeActive = true;
                continue;
              }
            }
            throw err;
          }
        }
      } catch (error) {
        if (!isRetireOrPark(error) && !(error instanceof tn.AntigravityAcpInputTransferError))
          gate.recordFailure(error);
        throw error;
      } finally {
        releaseLeases();
      }
    } finally {
      active.delete(input.sessionId);
    }
  }
  ah.attachAcpTerminalParkController(adapter, (id) => active.get(id), deps.terminalParkTimeoutMs);
  return adapter;
}
