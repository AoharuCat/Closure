import {
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  openRouterListDecisionModelsResultSchema,
  openRouterSignInResultSchema,
  openRouterSnapshotSchema,
  openRouterSyncResultSchema,
  type OpenRouterDesktopApi,
  type OpenRouterListDecisionModelsResult,
  type OpenRouterSignInInput,
  type OpenRouterSignInResult,
  type OpenRouterSnapshot,
  type OpenRouterSyncInput,
  type OpenRouterSyncResult,
} from '@closure/shared-contracts';
import { getDesktopNamespace } from './callDesktop';

export function createDefaultOpenRouterSnapshot(): OpenRouterSnapshot {
  return {
    status: 'disconnected',
    endpoint: OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
    hasStoredKey: false,
    models: [],
  };
}

function resolveBridge(): OpenRouterDesktopApi | undefined {
  if (typeof window === 'undefined') return undefined;
  const models = getDesktopNamespace('models');
  if (models && typeof models.openrouterGetSnapshot === 'function') {
    return {
      getSnapshot: () => models.openrouterGetSnapshot!(),
      signIn: (input) => models.openrouterSignIn!(input),
      cancelSignIn: (input) => models.openrouterCancelSignIn!(input),
      signOut: () => models.openrouterSignOut!(),
      listDecisionModels: (input) => models.openrouterListDecisionModels!(input),
      syncConnection: (input) => models.openrouterSyncConnection!(input),
    };
  }
  return (window as unknown as { openrouter?: OpenRouterDesktopApi }).openrouter;
}

export async function getOpenRouterSnapshot(): Promise<OpenRouterSnapshot> {
  const bridge = resolveBridge();
  if (!bridge?.getSnapshot) return createDefaultOpenRouterSnapshot();
  try {
    const parsed = openRouterSnapshotSchema.safeParse(await bridge.getSnapshot());
    return parsed.success ? parsed.data : createDefaultOpenRouterSnapshot();
  } catch {
    return createDefaultOpenRouterSnapshot();
  }
}

export async function signInOpenRouter(
  input?: OpenRouterSignInInput,
): Promise<OpenRouterSignInResult> {
  const bridge = resolveBridge();
  if (!bridge?.signIn)
    return {
      ok: false,
      error: 'integration-unavailable',
      errorCode: 'operation-failed',
      snapshot: createDefaultOpenRouterSnapshot(),
    };
  try {
    const parsed = openRouterSignInResultSchema.safeParse(await bridge.signIn(input));
    return parsed.success
      ? parsed.data
      : {
          ok: false,
          error: 'invalid-response',
          errorCode: 'invalid-response',
          snapshot: createDefaultOpenRouterSnapshot(),
        };
  } catch {
    return {
      ok: false,
      error: 'operation-failed',
      errorCode: 'operation-failed',
      snapshot: createDefaultOpenRouterSnapshot(),
    };
  }
}

export async function cancelOpenRouterSignIn(input?: {
  attemptId?: string;
}): Promise<{ ok: boolean; snapshot?: OpenRouterSnapshot }> {
  const bridge = resolveBridge();
  if (!bridge?.cancelSignIn) return { ok: false, snapshot: createDefaultOpenRouterSnapshot() };
  try {
    const raw = await bridge.cancelSignIn(input);
    if (!raw || typeof raw !== 'object')
      return { ok: false, snapshot: createDefaultOpenRouterSnapshot() };
    const candidate = raw as { ok?: unknown; snapshot?: unknown };
    const parsedSnapshot =
      candidate.snapshot !== undefined
        ? openRouterSnapshotSchema.safeParse(candidate.snapshot)
        : undefined;
    return {
      ok: candidate.ok === true,
      ...(parsedSnapshot?.success ? { snapshot: parsedSnapshot.data } : {}),
    };
  } catch {
    return { ok: false, snapshot: createDefaultOpenRouterSnapshot() };
  }
}

export async function signOutOpenRouter(): Promise<{
  ok: boolean;
  error?: string;
  snapshot: OpenRouterSnapshot;
}> {
  const bridge = resolveBridge();
  if (!bridge?.signOut)
    return {
      ok: false,
      error: 'integration-unavailable',
      snapshot: createDefaultOpenRouterSnapshot(),
    };
  try {
    const raw = await bridge.signOut();
    if (!raw || typeof raw !== 'object')
      return { ok: false, error: 'invalid-response', snapshot: createDefaultOpenRouterSnapshot() };
    const candidate = raw as { ok?: unknown; error?: unknown; snapshot?: unknown };
    const parsedSnapshot = openRouterSnapshotSchema.safeParse(candidate.snapshot);
    return {
      ok: candidate.ok === true,
      ...(typeof candidate.error === 'string' && candidate.error.length > 0
        ? { error: candidate.error }
        : {}),
      snapshot: parsedSnapshot.success ? parsedSnapshot.data : createDefaultOpenRouterSnapshot(),
    };
  } catch {
    return { ok: false, error: 'operation-failed', snapshot: createDefaultOpenRouterSnapshot() };
  }
}

export async function listOpenRouterDecisionModels(input?: {
  refresh?: boolean;
}): Promise<OpenRouterListDecisionModelsResult> {
  const bridge = resolveBridge();
  if (!bridge?.listDecisionModels)
    return { ok: false, error: 'integration-unavailable', errorCode: 'operation-failed' };
  try {
    const parsed = openRouterListDecisionModelsResultSchema.safeParse(
      await bridge.listDecisionModels(input),
    );
    return parsed.success
      ? parsed.data
      : { ok: false, error: 'invalid-response', errorCode: 'invalid-response' };
  } catch {
    return { ok: false, error: 'operation-failed', errorCode: 'operation-failed' };
  }
}

export async function syncOpenRouterConnection(
  input?: OpenRouterSyncInput,
): Promise<OpenRouterSyncResult> {
  const bridge = resolveBridge();
  if (!bridge?.syncConnection)
    return {
      ok: false,
      error: 'integration-unavailable',
      errorCode: 'operation-failed',
      snapshot: createDefaultOpenRouterSnapshot(),
    };
  try {
    const parsed = openRouterSyncResultSchema.safeParse(await bridge.syncConnection(input));
    return parsed.success
      ? parsed.data
      : {
          ok: false,
          error: 'invalid-response',
          errorCode: 'invalid-response',
          snapshot: createDefaultOpenRouterSnapshot(),
        };
  } catch {
    return {
      ok: false,
      error: 'operation-failed',
      errorCode: 'operation-failed',
      snapshot: createDefaultOpenRouterSnapshot(),
    };
  }
}

export const openRouterApi: OpenRouterDesktopApi = {
  getSnapshot: getOpenRouterSnapshot,
  signIn: signInOpenRouter,
  cancelSignIn: cancelOpenRouterSignIn,
  signOut: signOutOpenRouter,
  listDecisionModels: listOpenRouterDecisionModels,
  syncConnection: syncOpenRouterConnection,
};
