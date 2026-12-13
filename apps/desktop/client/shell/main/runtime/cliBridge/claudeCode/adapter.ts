import type {
  CliCapabilities,
  CliDiscoveryInput,
  CliDiscoveryResult,
  CliPreparedTurn,
  CliProviderAdapter,
  CliTurnCallbacks,
  CliTurnCompletion,
  CliTurnInput,
} from '@closure/shared-contracts';
import {
  DEFAULT_TRANSIENT_RETRY_DELAYS_MS,
  withPolicyRetry,
  type RetrySleepFn,
} from '@closure/model-protocols';
import { notifyModelRetryEvent } from '../../../model/modelRetryContext';
import { registerCliProviderAdapter } from '../providerRegistry';
import { createClaudeProfile, resolveClaudeExecutable } from './environment';
import { qualifyClaudeCompatibility } from './compatibility';
import type { ClaudeImageTransportFactory } from './imageTransport';
import {
  abortable,
  abortError,
  bounded,
  closeClaudeResources,
  OwnedClaudeProcesses,
} from './process';
import {
  checkClaudePolicy,
  ClaudeCliTurnError,
  createClaudeTurn,
  discoverClaudeModels,
  loadClaudeSdk,
  type ClaudeSdk,
  type ClaudeRunningTurn,
} from './sdkSession';
import { getLogger } from '../../../logger';

const DISCOVERY_FAILURES = {
  executable: 'claude-cli-discovery-executable-failed',
  profile: 'claude-cli-discovery-profile-failed',
  'sdk-load': 'claude-cli-discovery-sdk-load-failed',
  policy: 'claude-cli-discovery-policy-failed',
  compatibility: 'claude-cli-discovery-compatibility-failed',
  version: 'claude-cli-discovery-version-failed',
  authentication: 'claude-cli-discovery-authentication-failed',
  catalog: 'claude-cli-discovery-catalog-failed',
  'source-check': 'claude-cli-discovery-source-check-failed',
  'process-cleanup': 'claude-cli-discovery-process-cleanup-failed',
  'profile-cleanup': 'claude-cli-discovery-profile-cleanup-failed',
} as const;
type DiscoveryStage = keyof typeof DISCOVERY_FAILURES;
const DISCOVERY_ERROR_KINDS = {
  'claude-cli-config-reference-invalid': 'invalid-config-reference',
  'claude-cli-auth-reference-invalid': 'invalid-config-document',
  'claude-cli-auth-reference-missing': 'missing-auth-reference',
  'claude-cli-api-config-invalid': 'invalid-api-config',
  'claude-cli-api-endpoint-invalid': 'invalid-api-endpoint',
  'claude-cli-oauth-expiry-invalid': 'invalid-oauth-expiry',
  'claude-cli-oauth-refresh-required': 'oauth-refresh-required',
  'claude-cli-source-unstable': 'unstable-config-source',
  'claude-cli-policy-unavailable': 'policy-unavailable',
  'claude-cli-managed-policy-unqualified': 'managed-policy-unqualified',
  'claude-cli-compatibility-sdk-contract': 'sdk-contract',
  'claude-cli-compatibility-artifact-unavailable': 'artifact-unavailable',
  'claude-cli-compatibility-sdk-restart-required': 'sdk-restart-required',
  'claude-cli-discovery-timeout': 'deadline',
} as const;
const DISCOVERY_SYSTEM_KINDS = {
  ENOENT: 'source-not-found',
  ENOTDIR: 'source-not-directory',
  EACCES: 'access-denied',
  EPERM: 'access-denied',
  ERR_MODULE_NOT_FOUND: 'sdk-module-not-found',
  MODULE_NOT_FOUND: 'sdk-module-not-found',
  ERR_INVALID_PACKAGE_CONFIG: 'sdk-package-invalid',
} as const;
type DiscoveryFailureKind =
  | (typeof DISCOVERY_ERROR_KINDS)[keyof typeof DISCOVERY_ERROR_KINDS]
  | (typeof DISCOVERY_SYSTEM_KINDS)[keyof typeof DISCOVERY_SYSTEM_KINDS]
  | 'unclassified';
function discoveryFailure(stage: DiscoveryStage, error: unknown, cancelled = false): string {
  let code: string | undefined;
  let failureKind: DiscoveryFailureKind = 'unclassified';
  try {
    const message: unknown = error instanceof Error ? error.message : undefined;
    if (typeof message === 'string' && /^claude-cli-[a-z0-9-]+$/.test(message)) code = message;
    if (typeof message === 'string' && Object.hasOwn(DISCOVERY_ERROR_KINDS, message))
      failureKind = DISCOVERY_ERROR_KINDS[message as keyof typeof DISCOVERY_ERROR_KINDS];
  } catch {
    /* An error getter must not replace cancellation or a cleanup outcome. */
  }
  if (failureKind === 'unclassified') {
    try {
      const systemCode: unknown =
        error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (typeof systemCode === 'string' && Object.hasOwn(DISCOVERY_SYSTEM_KINDS, systemCode))
        failureKind = DISCOVERY_SYSTEM_KINDS[systemCode as keyof typeof DISCOVERY_SYSTEM_KINDS];
    } catch {
      /* System-code getters are equally untrusted. */
    }
  }
  try {
    // A matching error string is not a logging trust boundary. Emit only local enums.
    getLogger().warn(
      {
        stage,
        failureClass: cancelled ? 'cancelled' : code ? 'coded-error' : 'unexpected-error',
        failureKind,
      },
      'claude-cli:discovery-failed',
    );
  } catch {
    /* Logging must not replace the discovery or cleanup outcome. */
  }
  return code ?? DISCOVERY_FAILURES[stage];
}

/** Required contracts are checked against actual installed code in an isolated local peer. */
export const CLAUDE_CAPABILITIES: CliCapabilities = {
  text: true,
  closureTools: true,
  streaming: true,
  structuredOutput: true,
  vision: false,
  nativeImageInput: 'unverified',
  toolIsolation: 'verified',
  dynamicTools: 'live',
  roundLimit: 'provider',
  usage: 'turn',
  // Continue/fork reconstructs the host's exact committed slice in a fresh CLI; no private SDK resume.
  exactResume: true,
  // Request output control maps to CLAUDE_CODE_MAX_OUTPUT_TOKENS, not an invocation token budget.
  outputTokenLimit: true,
  thinkingLevels: ['off', 'low', 'medium', 'high', 'max', 'custom'],
};
interface ClaudeAdapterDependencies {
  loadSdk?: () => Promise<ClaudeSdk>;
  resolveExecutable?: typeof resolveClaudeExecutable;
  createProfile?: typeof createClaudeProfile;
  createProcesses?: () => OwnedClaudeProcesses;
  qualifyCompatibility?: typeof qualifyClaudeCompatibility;
  createImageTransport?: ClaudeImageTransportFactory;
  retryDelaysMs?: readonly number[];
  retrySleep?: RetrySleepFn;
}
function linkedController(signal?: AbortSignal): { controller: AbortController; release(): void } {
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason ?? abortError());
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error('claude-cli-discovery-timeout')),
    25_000,
  );
  return {
    controller,
    release: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    },
  };
}
async function probeVersion(
  owned: OwnedClaudeProcesses,
  executable: string,
  profile: Awaited<ReturnType<typeof createClaudeProfile>>,
  signal: AbortSignal,
): Promise<string> {
  const result = await owned.command(executable, ['--version'], profile.env, profile.cwd, signal);
  const version = result.stdout.match(
    /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=\s|$)/,
  )?.[1];
  if (result.code !== 0 || !version) throw new Error('claude-cli-version-probe-failed');
  return version;
}
async function probeAuth(
  owned: OwnedClaudeProcesses,
  executable: string,
  profile: Awaited<ReturnType<typeof createClaudeProfile>>,
  signal: AbortSignal,
): Promise<boolean> {
  // API credentials are configuration evidence. CLI account labels do not prove a gateway's backend.
  if (profile.configuration?.configurationSource === 'api-config')
    return Boolean(profile.env.ANTHROPIC_AUTH_TOKEN || profile.env.ANTHROPIC_API_KEY);
  const result = await owned.command(
    executable,
    ['auth', 'status', '--json'],
    profile.env,
    profile.cwd,
    signal,
  );
  let status: { loggedIn?: unknown; apiProvider?: unknown; authMethod?: unknown };
  try {
    status = JSON.parse(result.stdout);
  } catch {
    throw new Error('claude-cli-auth-status-invalid');
  }
  if (status.apiProvider !== 'firstParty') throw new Error('claude-cli-backend-unqualified');
  if (status.loggedIn === false) return false;
  if (
    status.loggedIn !== true ||
    result.code !== 0 ||
    !['claude.ai', 'oauth', 'oauth_token', 'claudeAi'].includes(String(status.authMethod))
  )
    throw new Error('claude-cli-auth-method-unqualified');
  return true;
}
export function createClaudeCodeCliAdapter(
  deps: ClaudeAdapterDependencies = {},
): CliProviderAdapter {
  const active = new Map<string, ClaudeRunningTurn>();
  const available = new Map<string, Set<string>>();
  const artifacts = new Map<string, readonly string[]>();
  const imageSources = new WeakMap<CliDiscoveryResult, boolean>();
  const resolve = deps.resolveExecutable ?? resolveClaudeExecutable;
  const profileOf = deps.createProfile ?? createClaudeProfile;
  const processes = deps.createProcesses ?? (() => new OwnedClaudeProcesses());
  const load = deps.loadSdk ?? loadClaudeSdk;
  const compatible = deps.qualifyCompatibility ?? qualifyClaudeCompatibility;
  const imageCapabilities = (
    modelVision: boolean | undefined,
    transport: boolean,
  ): Pick<CliCapabilities, 'vision' | 'nativeImageInput'> => ({
    vision: modelVision === true,
    nativeImageInput:
      modelVision === false
        ? 'unsupported'
        : modelVision === true && transport
          ? 'supported'
          : 'unverified',
  });
  const retainCatalog = (identity: string, models: readonly { value: string }[]) => {
    const present = new Set(models.map((model) => model.value)),
      successes = available.get(identity);
    if (successes) for (const id of successes) if (!present.has(id)) successes.delete(id);
  };
  const revokeAvailability = (identity: string, model: string, failure: unknown) => {
    let current = failure;
    for (let depth = 0; depth < 8 && current instanceof Error; depth++, current = current.cause) {
      if (
        [
          'claude-cli-authentication-failed',
          'claude-cli-not-authenticated',
          'claude-cli-oauth-org-not-allowed',
          'claude-cli-account-on-hold',
          'claude-cli-verification-required',
          'claude-cli-billing-error',
          'claude-cli-cloud-credential-error',
        ].includes(current.message)
      ) {
        available.delete(identity);
        return;
      }
      if (current.message === 'claude-cli-model-not-found') available.get(identity)?.delete(model);
    }
  };
  const adapter: CliProviderAdapter = {
    protocol: 'claude-code-cli',
    capabilities: CLAUDE_CAPABILITIES,
    resolveExecutable: async (input, signal) => {
      if (signal?.aborted) throw signal.reason ?? abortError();
      if (input.protocol !== 'claude-code-cli') throw new Error('claude-cli-provider-mismatch');
      const executable = await (signal
        ? abortable(resolve(input.executable), signal)
        : resolve(input.executable));
      if (signal?.aborted) throw signal.reason ?? abortError();
      if (!executable) throw new Error('claude-cli-executable-not-found');
      return executable;
    },
    qualifyTurn: async (input, signal) => {
      const discovered = await adapter.discover(input, signal);
      if (discovered.status !== 'ready' && discovered.status !== 'catalog') {
        if (discovered.detail?.startsWith('claude-cli-compatibility-'))
          throw new Error(discovered.detail);
        throw new Error('claude-cli-qualification:' + discovered.status);
      }
      const model = discovered.models.find((model) => model.id === input.modelId);
      if (!model) throw new Error('claude-cli-selected-model-unavailable');
      // Catalog qualification permits an attempt; successful entitlement is reported separately.
      return {
        ...(model.capabilities ?? CLAUDE_CAPABILITIES),
        ...imageCapabilities(input.modelVision, imageSources.get(discovered) === true),
        ...(discovered.version ? { executableVersion: discovered.version } : {}),
        ...(discovered.executable && artifacts.has(discovered.executable)
          ? { executableArtifacts: artifacts.get(discovered.executable) }
          : {}),
      };
    },
    prepareTurn: async (selected, signal): Promise<CliPreparedTurn> => {
      if (signal?.aborted) throw signal.reason ?? abortError();
      if (selected.protocol !== 'claude-code-cli') throw new Error('claude-cli-provider-mismatch');
      const input = { ...selected };
      const linked = linkedController(signal),
        owned = processes();
      let profile: Awaited<ReturnType<typeof createClaudeProfile>> | undefined;
      try {
        const executable = await abortable(resolve(input.executable), linked.controller.signal);
        if (!executable) throw new Error('claude-cli-executable-not-found');
        const pending = profileOf(input.configRef);
        try {
          profile = await abortable(pending, linked.controller.signal);
        } catch (error) {
          void pending.then((value) => value.close()).catch(() => undefined);
          throw error;
        }
        const captured = profile;
        if (!captured.assertCurrent) throw new Error('claude-cli-prepared-source-unqualified');
        const sdk = await abortable(load(), linked.controller.signal);
        await abortable(captured.assertCurrent(linked.controller.signal), linked.controller.signal);
        await abortable(checkClaudePolicy(sdk, captured), linked.controller.signal);
        const compatibility = await compatible(executable, sdk, linked.controller.signal);
        const version = await probeVersion(owned, executable, captured, linked.controller.signal);
        const identity = `${compatibility.identity}|${version}|${captured.identity}`;
        if (!(await probeAuth(owned, executable, captured, linked.controller.signal))) {
          available.delete(identity);
          throw new Error('claude-cli-not-authenticated');
        }
        const catalog = await discoverClaudeModels(
          sdk,
          executable,
          captured,
          owned,
          linked.controller.signal,
        );
        retainCatalog(identity, catalog.models);
        if (
          captured.configuration?.configurationSource !== 'api-config' &&
          catalog.account.apiProvider !== 'firstParty'
        )
          throw new Error('claude-cli-backend-unqualified');
        await compatibility.assertCurrent(linked.controller.signal);
        const model = catalog.models.find((value) => value.value === input.modelId);
        if (!model) throw new Error('claude-cli-selected-model-unavailable');
        await captured.assertCurrent(linked.controller.signal);
        const qualification = Object.freeze({
          ...CLAUDE_CAPABILITIES,
          ...imageCapabilities(input.modelVision, !!captured.imageRequestSource),
          executableVersion: version,
          executableArtifacts: compatibility.artifacts,
          thinkingLevels: [
            'off' as const,
            ...(model.supportsEffort
              ? (model.supportedEffortLevels ?? []).filter(
                  (level): level is 'low' | 'medium' | 'high' | 'max' =>
                    ['low', 'medium', 'high', 'max'].includes(level),
                )
              : []),
          ],
        });
        let state: 'prepared' | 'running' | 'consumed' | 'closed' = 'prepared';
        let closing: Promise<void> | undefined,
          turn: ClaudeRunningTurn | undefined,
          runOwned: OwnedClaudeProcesses | undefined;
        let running = false;
        const controller = new AbortController();
        const close = (): Promise<void> =>
          (closing ??= (async () => {
            state = 'closed';
            signal?.removeEventListener('abort', aborted);
            controller.abort(controller.signal.reason ?? abortError());
            const cleanup = await closeClaudeResources([
              {
                code: 'claude-cli-interrupt-cleanup-failed',
                close: async () => {
                  if (running) await turn?.cancel('prepared-close');
                },
              },
              {
                code: 'claude-cli-process-cleanup-failed',
                close: async () => {
                  await runOwned?.close();
                },
              },
              { code: 'claude-cli-profile-cleanup-failed', close: () => captured.close() },
            ]);
            if (cleanup.length) throw new Error(cleanup[0]);
          })());
        const aborted = () => {
          controller.abort(signal?.reason ?? abortError());
          void close().catch(() => undefined);
        };
        const assertCurrent = async (currentSignal: AbortSignal): Promise<void> => {
          if (currentSignal.aborted) throw currentSignal.reason ?? abortError();
          if (controller.signal.aborted) throw controller.signal.reason ?? abortError();
          if (state === 'closed') throw new Error('claude-cli-prepared-closed');
          try {
            await bounded(
              abortable(
                (async () => {
                  await compatibility.assertCurrent(currentSignal);
                  await captured.assertCurrent!(currentSignal);
                  await checkClaudePolicy(sdk, captured);
                })(),
                currentSignal,
              ),
              5000,
              'claude-cli-source-check-timeout',
            );
            if (currentSignal.aborted) throw currentSignal.reason ?? abortError();
            if (controller.signal.aborted) throw controller.signal.reason ?? abortError();
          } catch (error) {
            controller.abort(error);
            if (!running) {
              try {
                await close();
              } catch {
                /* Preserve the source/cancellation failure. */
              }
            }
            throw error;
          }
        };
        signal?.addEventListener('abort', aborted, { once: true });
        if (signal?.aborted) {
          aborted();
          throw signal.reason ?? abortError();
        }
        return {
          qualification,
          assertCurrent,
          close,
          run: async (turnInput, callbacks) => {
            if (signal?.aborted) throw signal.reason ?? abortError();
            if (state !== 'prepared') throw new Error('claude-cli-prepared-consumed');
            state = 'running';
            running = true;
            let registered = false,
              failure: unknown,
              failed = false,
              completion: CliTurnCompletion | undefined;
            const abort = () => controller.abort(turnInput.signal.reason ?? abortError());
            turnInput.signal.addEventListener('abort', abort, { once: true });
            try {
              if (
                turnInput.protocol !== input.protocol ||
                turnInput.executable !== executable ||
                turnInput.modelId !== input.modelId ||
                turnInput.configRef !== input.configRef
              )
                throw new Error('claude-cli-prepared-input-mismatch');
              if (turnInput.signal.aborted) throw turnInput.signal.reason ?? abortError();
              if (active.has(turnInput.sessionId)) throw new Error('claude-cli-session-busy');
              active.set(turnInput.sessionId, {
                cancel: async () => {
                  controller.abort(abortError());
                },
                refresh: async () => {
                  throw new Error('claude-cli-tool-refresh-not-ready');
                },
                run: async () => {
                  throw new Error('claude-cli-turn-not-started');
                },
              });
              registered = true;
              await assertCurrent(controller.signal);
              const delaysMs = deps.retryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
              completion = await withPolicyRetry(
                async (retryCtx) => {
                  if (retryCtx.attempt > 1) {
                    await runOwned?.close().catch(() => undefined);
                    await assertCurrent(controller.signal);
                  }
                  const attemptOwned = processes();
                  runOwned = attemptOwned;
                  const observedCallbacks: CliTurnCallbacks = {
                    ...callbacks,
                    onDelta(field, text) {
                      if (field === 'text' && text.length > 0) retryCtx.markChunkEmitted();
                      callbacks.onDelta(field, text);
                    },
                    async onAssistant(batch) {
                      if (batch.text.length > 0 || batch.toolCalls.length > 0)
                        retryCtx.markChunkEmitted();
                      return callbacks.onAssistant(batch);
                    },
                  };
                  turn = createClaudeTurn(
                    sdk,
                    { ...turnInput, executable, signal: controller.signal },
                    observedCallbacks,
                    captured,
                    attemptOwned,
                    assertCurrent,
                    deps.createImageTransport,
                  );
                  active.set(turnInput.sessionId, turn);
                  return turn.run();
                },
                {
                  idempotent: true,
                  delaysMs,
                  maxAttempts: delaysMs.length + 1,
                  signal: controller.signal,
                  ...(deps.retrySleep ? { sleep: deps.retrySleep } : {}),
                  onRetry(info) {
                    notifyModelRetryEvent(
                      {
                        attempt: info.attempt,
                        maxRetries: info.maxRetries,
                        delayMs: info.delayMs,
                        nextRetryAt: info.nextRetryAt,
                        reasonCode: info.reasonCode,
                        modelId: turnInput.modelId,
                        protocol: turnInput.protocol,
                      },
                      callbacks.onRetry,
                    );
                  },
                },
              );
              const models = available.get(identity) ?? new Set<string>();
              models.add(input.modelId);
              available.set(identity, models);
            } catch (error) {
              revokeAvailability(identity, input.modelId, error);
              failed = true;
              failure = error;
            } finally {
              running = false;
              turnInput.signal.removeEventListener('abort', abort);
              if (registered) active.delete(turnInput.sessionId);
              if (!failed) {
                try {
                  // The completed query/tree ends here. Only its captured source
                  // guard survives until the external owner's explicit close.
                  await runOwned?.close();
                } catch (error) {
                  failed = true;
                  failure = new ClaudeCliTurnError(
                    error,
                    completion?.usage,
                    completion?.reportedModelIds ?? [],
                  );
                }
                if (!failed && controller.signal.aborted) {
                  failed = true;
                  failure = new ClaudeCliTurnError(
                    controller.signal.reason ?? abortError(),
                    completion?.usage,
                    completion?.reportedModelIds ?? [],
                  );
                }
                if (!failed) {
                  state = 'consumed';
                  turn = undefined;
                  runOwned = undefined;
                }
              }
              if (failed) {
                try {
                  await close();
                } catch (error) {
                  if (failure instanceof ClaudeCliTurnError)
                    failure.cleanupFailures = [
                      ...failure.cleanupFailures,
                      'claude-cli-prepared-cleanup-failed',
                    ];
                  else if (failure === undefined) failure = error;
                }
              }
            }
            if (failed) {
              if (completion?.usage) {
                try {
                  callbacks.onUsage(completion.usage, 'claude-failed-completion-usage');
                } catch {
                  if (failure instanceof ClaudeCliTurnError)
                    failure.cleanupFailures = [
                      ...failure.cleanupFailures,
                      'claude-cli-usage-observation-failed',
                    ];
                }
              }
              throw failure;
            }
            return completion!;
          },
        };
      } catch (error) {
        await closeClaudeResources([
          { code: 'claude-cli-process-cleanup-failed', close: () => owned.close() },
          {
            code: 'claude-cli-profile-cleanup-failed',
            close: async () => {
              await profile?.close();
            },
          },
        ]);
        throw error;
      } finally {
        linked.release();
      }
    },
    discover: async (
      input: CliDiscoveryInput,
      signal?: AbortSignal,
    ): Promise<CliDiscoveryResult> => {
      const linked = linkedController(signal);
      const owned = processes();
      let profile: Awaited<ReturnType<typeof createClaudeProfile>> | undefined;
      let executable: string | undefined;
      let version: string | undefined;
      let stage: DiscoveryStage = 'executable';
      try {
        if (input.protocol !== 'claude-code-cli') throw new Error('claude-cli-provider-mismatch');
        if (linked.controller.signal.aborted) throw linked.controller.signal.reason ?? abortError();
        executable = await abortable(resolve(input.executable), linked.controller.signal);
        if (!executable)
          return {
            protocol: 'claude-code-cli',
            status: 'not-installed',
            checkedAt: Date.now(),
            models: [],
            detail: 'claude-cli-executable-not-found',
          };
        stage = 'profile';
        const pending = profileOf(input.configRef);
        try {
          profile = await abortable(pending, linked.controller.signal);
        } catch (error) {
          void pending.then(
            async (value) => {
              try {
                await value.close();
              } catch (failure) {
                discoveryFailure('profile-cleanup', failure);
              }
            },
            () => undefined,
          );
          throw error;
        }
        stage = 'sdk-load';
        const sdk = await abortable(load(), linked.controller.signal);
        stage = 'policy';
        await abortable(checkClaudePolicy(sdk, profile), linked.controller.signal);
        stage = 'compatibility';
        const compatibility = await abortable(
          compatible(executable, sdk, linked.controller.signal),
          linked.controller.signal,
        );
        stage = 'version';
        version = await abortable(
          probeVersion(owned, executable, profile, linked.controller.signal),
          linked.controller.signal,
        );
        stage = 'authentication';
        const authenticated = await abortable(
          probeAuth(owned, executable, profile, linked.controller.signal),
          linked.controller.signal,
        );
        const identity = `${compatibility.identity}|${version}|${profile.identity}`;
        if (!authenticated) available.delete(identity);
        stage = 'catalog';
        const discovered = await abortable(
          discoverClaudeModels(sdk, executable, profile, owned, linked.controller.signal),
          linked.controller.signal,
        );
        stage = 'source-check';
        await abortable(
          compatibility.assertCurrent(linked.controller.signal),
          linked.controller.signal,
        );
        if (
          profile.configuration?.configurationSource !== 'api-config' &&
          discovered.account.apiProvider !== 'firstParty'
        )
          throw new Error('claude-cli-backend-unqualified');
        retainCatalog(identity, discovered.models);
        artifacts.set(executable, compatibility.artifacts);
        const result: CliDiscoveryResult = {
          protocol: 'claude-code-cli',
          executable,
          version,
          ...(profile.configuration ?? {}),
          status: authenticated
            ? available.get(identity)?.size
              ? 'ready'
              : 'catalog'
            : 'not-authenticated',
          checkedAt: Date.now(),
          detail: authenticated
            ? 'claude-cli-catalog-not-entitlement-proof'
            : 'claude-cli-authentication-required',
          models: discovered.models.map((model) => ({
            id: model.value,
            name: model.displayName,
            availability:
              authenticated && available.get(identity)?.has(model.value) ? 'available' : 'catalog',
            capabilities: {
              ...CLAUDE_CAPABILITIES,
              thinkingLevels: [
                'off',
                ...(model.supportsEffort
                  ? (model.supportedEffortLevels ?? []).filter(
                      (level): level is 'low' | 'medium' | 'high' | 'max' =>
                        ['low', 'medium', 'high', 'max'].includes(level),
                    )
                  : []),
              ],
            },
          })),
        };
        imageSources.set(result, !!profile.imageRequestSource);
        return result;
      } catch (error) {
        const code = discoveryFailure(stage, error, signal?.aborted);
        if (signal?.aborted) throw signal.reason ?? abortError();
        // Retain existing coded refusals; unknown errors expose only a fixed local stage.
        return {
          protocol: 'claude-code-cli',
          ...(executable ? { executable } : {}),
          ...(version ? { version } : {}),
          status: 'unavailable',
          checkedAt: Date.now(),
          models: [],
          detail: code,
        };
      } finally {
        linked.release();
        try {
          await owned.close().catch((error) => {
            discoveryFailure('process-cleanup', error);
            throw error;
          });
        } finally {
          await profile?.close().catch((error) => {
            discoveryFailure('profile-cleanup', error);
            throw error;
          });
        }
      }
    },
    runTurn: async (input: CliTurnInput, callbacks: CliTurnCallbacks) => {
      if (input.signal.aborted) throw input.signal.reason ?? abortError();
      if (active.has(input.sessionId)) throw new Error('claude-cli-session-busy');
      const owned = processes();
      const controller = new AbortController();
      const placeholder: ClaudeRunningTurn = {
        run: async () => {
          throw new Error('claude-cli-turn-not-started');
        },
        refresh: async () => {
          throw new Error('claude-cli-tool-refresh-not-ready');
        },
        cancel: async () => {
          controller.abort(abortError());
          await owned.close();
        },
      };
      active.set(input.sessionId, placeholder);
      const aborted = () => controller.abort(input.signal.reason ?? abortError());
      input.signal.addEventListener('abort', aborted, { once: true });
      let profile: Awaited<ReturnType<typeof createClaudeProfile>> | undefined;
      let failed = false;
      let failure: unknown;
      let completion: CliTurnCompletion | undefined;
      let identity: string | undefined;
      try {
        const executable = await resolve(input.executable);
        if (!executable) throw new Error('claude-cli-executable-not-found');
        profile = await profileOf(input.configRef);
        const sdk = await abortable(load(), controller.signal);
        await abortable(checkClaudePolicy(sdk, profile), controller.signal);
        const compatibility = await compatible(executable, sdk, controller.signal);
        const version = await probeVersion(owned, executable, profile, controller.signal);
        identity = `${compatibility.identity}|${version}|${profile.identity}`;
        if (!(await probeAuth(owned, executable, profile, controller.signal)))
          throw new Error('claude-cli-not-authenticated');
        if (controller.signal.aborted) throw controller.signal.reason ?? abortError();
        const delaysMs = deps.retryDelaysMs ?? DEFAULT_TRANSIENT_RETRY_DELAYS_MS;
        completion = await withPolicyRetry(
          async (retryCtx) => {
            if (retryCtx.attempt > 1) {
              await owned.close().catch(() => undefined);
            }
            const observedCallbacks: CliTurnCallbacks = {
              ...callbacks,
              onDelta(field, text) {
                if (field === 'text' && text.length > 0) retryCtx.markChunkEmitted();
                callbacks.onDelta(field, text);
              },
              async onAssistant(batch) {
                if (batch.text.length > 0 || batch.toolCalls.length > 0)
                  retryCtx.markChunkEmitted();
                return callbacks.onAssistant(batch);
              },
            };
            const turn = createClaudeTurn(
              sdk,
              { ...input, executable, signal: controller.signal },
              observedCallbacks,
              profile!,
              owned,
              compatibility.assertCurrent,
            );
            active.set(input.sessionId, turn);
            return turn.run();
          },
          {
            idempotent: true,
            delaysMs,
            maxAttempts: delaysMs.length + 1,
            signal: controller.signal,
            ...(deps.retrySleep ? { sleep: deps.retrySleep } : {}),
            onRetry(info) {
              notifyModelRetryEvent(
                {
                  attempt: info.attempt,
                  maxRetries: info.maxRetries,
                  delayMs: info.delayMs,
                  nextRetryAt: info.nextRetryAt,
                  reasonCode: info.reasonCode,
                  modelId: input.modelId,
                  protocol: input.protocol,
                },
                callbacks.onRetry,
              );
            },
          },
        );
        const models = available.get(identity) ?? new Set<string>();
        models.add(input.modelId);
        available.set(identity, models);
      } catch (error) {
        if (identity) revokeAvailability(identity, input.modelId, error);
        failed = true;
        failure = error;
      } finally {
        input.signal.removeEventListener('abort', aborted);
        active.delete(input.sessionId);
        const cleanup = await closeClaudeResources([
          { code: 'claude-cli-process-cleanup-failed', close: () => owned.close() },
          {
            code: 'claude-cli-profile-cleanup-failed',
            close: async () => {
              await profile?.close();
            },
          },
        ]);
        if (failure instanceof ClaudeCliTurnError)
          failure.cleanupFailures = [...new Set([...failure.cleanupFailures, ...cleanup])];
        if (!failed && cleanup.length) {
          failed = true;
          const cleanupFailure = new ClaudeCliTurnError(
            new Error(cleanup[0]),
            completion?.usage,
            completion?.reportedModelIds ?? [],
          );
          cleanupFailure.cleanupFailures = cleanup;
          failure = cleanupFailure;
        }
      }
      if (failed) {
        if (completion?.usage) {
          try {
            callbacks.onUsage(completion.usage, 'claude-failed-completion-usage');
          } catch {
            if (failure instanceof ClaudeCliTurnError)
              failure.cleanupFailures = [
                ...failure.cleanupFailures,
                'claude-cli-usage-observation-failed',
              ];
          }
        }
        throw failure;
      }
      return completion!;
    },
    refreshTools: async (sessionId, tools) => {
      const turn = active.get(sessionId);
      if (!turn) throw new Error('claude-cli-turn-not-active');
      await turn.refresh(tools);
    },
    cancel: async (sessionId, reason) => {
      await active.get(sessionId)?.cancel(reason);
    },
  };
  return adapter;
}
export function installClaudeCodeCliAdapter(): () => void {
  return registerCliProviderAdapter(createClaudeCodeCliAdapter());
}
