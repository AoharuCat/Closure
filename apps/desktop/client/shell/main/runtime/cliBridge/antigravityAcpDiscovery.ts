import type { NewSessionResponse, SessionConfigOption } from '@agentclientprotocol/sdk/unstable';
import {
  resolveModelInfo,
  type CliDiscoveryInput,
  type CliDiscoveryResult,
  type CliTurnQualification,
} from '@closure/shared-contracts';
import type { AntigravityAcpCliCapabilities } from './antigravityAcpBinaryContract';
import { AntigravityAcpConnectionRouter } from './antigravityAcpClient';
import { logAcpFailureDiagnostic } from './antigravityAcpDiagnostics';
import { disposeAntigravityAcpHostPool } from './antigravityAcpHostPool';
import {
  launchAntigravityAcpOfficialLogin,
  prepareAgyAcpLaunch,
  type PreparedAgyAcpLaunch,
} from './antigravityAcpLaunch';
import { resolveAntigravityExecutable } from './antigravityCatalog';

export type QualifyAntigravityAcpCatalog = (
  executable: string,
  signal?: AbortSignal,
) => Promise<
  Pick<CliTurnQualification, 'toolIsolation' | 'executableVersion'> & {
    readonly cliCapabilities?: AntigravityAcpCliCapabilities;
  }
>;

export interface AntigravityAcpDiscoveryDeps {
  readonly resolveExecutable?: typeof resolveAntigravityExecutable;
  readonly prepareLaunch?: (
    executable: string,
    signal?: AbortSignal,
    options?: { readonly cliCapabilities?: AntigravityAcpCliCapabilities },
  ) => Promise<PreparedAgyAcpLaunch>;
  readonly timeoutMs?: number;
}

const DEFAULT_DISCOVERY_TIMEOUT_MS = 30_000;
const abort = () => new DOMException('CLI catalog discovery cancelled', 'AbortError');

const AUTH_REQUIRED_RE =
  /authentication required|not logged in|login required|unauthenticated|no stored token|credentials? (?:missing|required|expired)/i;

interface DiscoveredModelEntry {
  readonly id: string;
  readonly name: string;
}

function extractModelsFromSessionResponse(session: NewSessionResponse): DiscoveredModelEntry[] {
  const seen = new Set<string>();
  const out: DiscoveredModelEntry[] = [];

  const reported = 'models' in session ? session.models : undefined;
  const available =
    reported && typeof reported === 'object' && 'availableModels' in reported
      ? (reported as { availableModels?: ReadonlyArray<{ modelId?: unknown; name?: unknown }> })
          .availableModels
      : undefined;
  if (Array.isArray(available)) {
    for (const item of available) {
      const id = typeof item?.modelId === 'string' ? item.modelId.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const displayName =
        typeof item?.name === 'string' && item.name.trim().length > 0
          ? item.name.trim()
          : resolveModelInfo(id).alias;
      out.push({ id, name: displayName });
    }
  }
  if (out.length > 0) return out;

  // Fallback: inspect `configOptions` model selector if `models.availableModels` is omitted.
  const configOptions: readonly SessionConfigOption[] = session.configOptions ?? [];
  const modelOption = configOptions.find(
    (option) => option.id === 'model' && option.type === 'select',
  );
  if (modelOption?.type === 'select') {
    const entries = modelOption.options.flatMap((entry) =>
      'options' in entry ? entry.options : [entry],
    );
    for (const entry of entries) {
      const id = typeof entry.value === 'string' ? entry.value.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const displayName =
        typeof entry.name === 'string' && entry.name.trim().length > 0
          ? entry.name.trim()
          : resolveModelInfo(id).alias;
      out.push({ id, name: displayName });
    }
  }
  return out;
}

function classifyDiscoveryFailure(error: unknown): {
  readonly status: 'not-authenticated' | 'unavailable';
  readonly detail: string;
} {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    const message =
      typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : '';
    if (code === -32000 || AUTH_REQUIRED_RE.test(message)) {
      return { status: 'not-authenticated', detail: 'cli-login-required' };
    }
    if (message === 'cli-login-required') {
      return { status: 'not-authenticated', detail: 'cli-login-required' };
    }
    if (message === 'acp-spike-unsupported-protocol') {
      return { status: 'unavailable', detail: 'cli-acp-protocol-incompatible' };
    }
    if (
      message === 'cli-acp-catalog-qualification-required' ||
      message === 'cli-acp-tool-isolation-unverified'
    ) {
      return { status: 'unavailable', detail: 'cli-acp-tool-isolation-unverified' };
    }
    if (message === 'cli-catalog-empty') {
      return { status: 'unavailable', detail: 'cli-catalog-empty' };
    }
    if (message === 'cli-acp-discovery-timeout') {
      return { status: 'unavailable', detail: 'cli-acp-discovery-timeout' };
    }
    if (/^cli-(?:acp|native|auth|login|catalog)-[a-z0-9-]+$/i.test(message)) {
      return { status: 'unavailable', detail: message };
    }
  }
  return { status: 'unavailable', detail: 'cli-acp-catalog-discovery-failed' };
}

/**
 * Standard zero-cost ACP catalog discovery (`initialize` -> `session/new` -> `session/close`).
 *
 * Strictly NEVER sends `session/prompt` (0 inference cost). Relies on native OS Keyring
 * credentials via the user's normal login while isolating all temporary session state/logs
 * into an ephemeral `<userData>/agy-acp-ephemeral/<runId>` directory that is deleted on exit.
 */
export async function discoverAntigravityAcpCatalog(
  input: CliDiscoveryInput,
  qualify: QualifyAntigravityAcpCatalog,
  signal?: AbortSignal,
  deps: AntigravityAcpDiscoveryDeps = {},
): Promise<CliDiscoveryResult> {
  const selected = { ...input };
  const outerSignal = signal ?? new AbortController().signal;
  if (outerSignal.aborted) throw abort();

  const resolveExec = deps.resolveExecutable ?? resolveAntigravityExecutable;
  const prepareLaunchFn = deps.prepareLaunch ?? prepareAgyAcpLaunch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;

  const timeoutController = new AbortController();
  const timeoutTimer = setTimeout(
    () => timeoutController.abort(new Error('cli-acp-discovery-timeout')),
    Math.max(1, timeoutMs),
  );
  timeoutTimer.unref?.();
  const combinedSignal = AbortSignal.any([outerSignal, timeoutController.signal]);

  let executable: string | undefined;
  let version: string | undefined;
  let launch: PreparedAgyAcpLaunch | undefined;
  let models: DiscoveredModelEntry[] = [];
  let failure: unknown;
  let workspaceDir: string | undefined;
  let diagnosticLogged = false;

  try {
    executable = await resolveExec(selected.executable);
    if (outerSignal.aborted) throw abort();
    if (!executable) {
      return {
        protocol: 'antigravity-cli',
        status: 'not-installed',
        detail: 'cli-native-executable-unavailable',
        models: [],
        checkedAt: Date.now(),
      };
    }

    const qualification = await qualify(executable, combinedSignal);
    if (qualification.toolIsolation !== 'verified' || !qualification.executableVersion) {
      throw new Error('cli-acp-tool-isolation-unverified');
    }
    version = qualification.executableVersion;

    launch = await prepareLaunchFn(executable, combinedSignal, {
      cliCapabilities: qualification.cliCapabilities,
    });
    launch.configure(combinedSignal, Date.now() + timeoutMs, async () => {
      await launch!.assertCurrent(combinedSignal);
    });

    const proc = await launch.start({
      purpose: 'catalog-discovery',
      cliCapabilities: qualification.cliCapabilities,
    });
    workspaceDir = proc.workspace?.runDir;

    const router = new AntigravityAcpConnectionRouter(proc.streams, {
      closeConnectionOnSlotFault: true,
    });
    try {
      await router.initialize(combinedSignal);
      const slot = await router.openSession(
        {
          request: {
            cwd: proc.workspace?.cwdDir ?? process.cwd(),
            mcpServers: [],
            _meta: { disableBuiltInTools: true },
          },
          onUpdate: () => {},
          // Plain zero-tool discovery session: strictly reject all tool permission requests.
          expectedMcpServerName: null,
        },
        combinedSignal,
      );
      try {
        models = extractModelsFromSessionResponse(slot.response);
      } finally {
        await slot.retire(new DOMException('ACP discovery finished', 'AbortError')).catch(() => {});
      }
      if (models.length === 0) {
        throw new Error('cli-catalog-empty');
      }
    } catch (innerError) {
      if (!outerSignal.aborted) {
        diagnosticLogged = true;
        await logAcpFailureDiagnostic({
          homeDir: workspaceDir,
          error: innerError,
          stage: 'catalog-discovery',
          mode: 'single-session',
        }).catch(() => {});
      }
      throw innerError;
    } finally {
      try {
        router.close(new DOMException('ACP discovery finished', 'AbortError'));
      } catch {
        /* ignore */
      }
      await proc.close().catch(() => {});
    }
  } catch (error) {
    failure = error;
    if (!outerSignal.aborted && !diagnosticLogged) {
      await logAcpFailureDiagnostic({
        homeDir: workspaceDir,
        error,
        stage: 'catalog-discovery',
        mode: 'single-session',
      }).catch(() => {});
    }
  } finally {
    clearTimeout(timeoutTimer);
    await launch?.close().catch(() => {});
  }

  if (
    outerSignal.aborted ||
    (failure instanceof Error && failure.name === 'AbortError' && !timeoutController.signal.aborted)
  ) {
    throw abort();
  }
  if (failure) {
    const classified = classifyDiscoveryFailure(failure);
    return {
      protocol: 'antigravity-cli',
      executable,
      version,
      models: [],
      checkedAt: Date.now(),
      status: classified.status,
      detail: classified.detail,
    };
  }

  return {
    protocol: 'antigravity-cli',
    executable,
    version,
    status: 'catalog',
    checkedAt: Date.now(),
    detail: 'cli-authenticated-catalog-generation-pending',
    models: models.map((model) => ({
      id: model.id,
      name: model.name,
      availability: 'catalog' as const,
    })),
  };
}

/**
 * Standard ACP account disconnect/logout:
 * 1. Disposes all warm ACP hosts and removes all ephemeral isolation workspaces;
 * 2. When `executable` is available and advertises `agentCapabilities.auth.logout`,
 *    invokes the standard ACP `logout` RPC on a fresh ephemeral handshake (zero inference).
 */
export async function logoutAntigravityAcpAccount(
  executable?: string,
  signal?: AbortSignal,
  deps: AntigravityAcpDiscoveryDeps = {},
): Promise<{ readonly loggedOut: boolean }> {
  await disposeAntigravityAcpHostPool().catch(() => {});
  const resolveExec = deps.resolveExecutable ?? resolveAntigravityExecutable;
  const resolved = await resolveExec(executable);
  if (!resolved) return { loggedOut: false };

  const prepareLaunchFn = deps.prepareLaunch ?? prepareAgyAcpLaunch;
  const timeoutController = new AbortController();
  const timer = setTimeout(
    () => timeoutController.abort(new Error('cli-acp-logout-timeout')),
    15_000,
  );
  timer.unref?.();
  const combined = signal
    ? AbortSignal.any([signal, timeoutController.signal])
    : timeoutController.signal;

  let launch: PreparedAgyAcpLaunch | undefined;
  try {
    launch = await prepareLaunchFn(resolved, combined);
    const proc = await launch.start({ purpose: 'account-logout' });
    const router = new AntigravityAcpConnectionRouter(proc.streams, {
      closeConnectionOnSlotFault: true,
    });
    try {
      const init = await router.initialize(combined);
      const authCaps = (init.agentCapabilities as { auth?: { logout?: unknown } } | undefined)
        ?.auth;
      if (!authCaps?.logout) {
        return { loggedOut: false };
      }
      await router.requestRaw('logout', {}, combined);
      return { loggedOut: true };
    } finally {
      try {
        router.close(new DOMException('ACP logout finished', 'AbortError'));
      } catch {
        /* ignore */
      }
      await proc.close().catch(() => {});
    }
  } finally {
    clearTimeout(timer);
    await launch?.close().catch(() => {});
  }
}

/**
 * Standard in-app account switch / re-login flow:
 * 1. Closes all warm ACP hosts & deletes ephemeral workspaces;
 * 2. Best-effort invokes standard ACP `logout` (if supported);
 * 3. Launches the official documented `agy acp --login` interactive browser auth;
 * 4. Immediately refreshes the model catalog via zero-cost ACP discovery.
 */
export async function reloginAntigravityAcpAccount(
  input: CliDiscoveryInput,
  qualify: QualifyAntigravityAcpCatalog,
  signal?: AbortSignal,
  deps: AntigravityAcpDiscoveryDeps = {},
): Promise<CliDiscoveryResult> {
  const resolveExec = deps.resolveExecutable ?? resolveAntigravityExecutable;
  const executable = await resolveExec(input.executable);
  if (!executable) {
    return {
      protocol: 'antigravity-cli',
      status: 'not-installed',
      detail: 'cli-native-executable-unavailable',
      models: [],
      checkedAt: Date.now(),
    };
  }
  await logoutAntigravityAcpAccount(executable, signal, deps).catch(() => {});
  await launchAntigravityAcpOfficialLogin(executable, signal);
  return discoverAntigravityAcpCatalog({ ...input, executable }, qualify, signal, deps);
}
