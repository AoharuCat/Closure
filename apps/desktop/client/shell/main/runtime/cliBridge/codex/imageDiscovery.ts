import type { CliDiscoveryResult } from '@closure/shared-contracts';
import {
  CodexCliError,
  codexAccountMetadata,
  readCodexCatalog,
} from '@closure/model-protocols/codex-cli';
import { createCodexProfile, openCodexProfile } from '@closure/pi-runtime-host/runtime/cliBridge/codex/profile';
import { codexVersion, resolveCodexCommand } from '@closure/pi-runtime-host/runtime/cliBridge/codex/process';
import {
  getDesktopCodexDedicatedLogin,
  getDesktopCodexManagedAuth,
} from '../codexManagedAuthDesktop';
import type { SavedCodexConnection } from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedSource';

/** Image Studio catalog only. Selection comes from the saved Main connection.
 * Catalog membership is not image entitlement; executeCodexImageOperation still
 * qualifies the actual image protocol, account, model and every owned effect. */
export async function discoverCodexImageCatalog(
  saved: SavedCodexConnection,
  signal: AbortSignal,
): Promise<CliDiscoveryResult> {
  signal.throwIfAborted();
  if (!saved.configRef?.trim())
    return {
      protocol: 'codex-cli',
      status: 'not-authenticated',
      checkedAt: Date.now(),
      models: [],
      detail: 'codex-dedicated-login-required',
    };
  const command = resolveCodexCommand(saved.executable);
  const profile = await createCodexProfile(command, saved.configRef, signal, {
    managedAuth: getDesktopCodexManagedAuth,
    dedicatedAuth: getDesktopCodexDedicatedLogin,
  });
  let rpc: Awaited<ReturnType<typeof openCodexProfile>> | undefined;
  const failures: unknown[] = [];
  let result: CliDiscoveryResult | undefined;
  try {
    const current = profile.authentication
      ? AbortSignal.any([signal, profile.authentication.signal])
      : signal;
    const version = await codexVersion(command, profile.env, current);
    rpc = await openCodexProfile(command, profile, current, version);
    const account = await codexAccountMetadata(rpc, current);
    await profile.authentication?.check();
    const models = await readCodexCatalog(rpc, current);
    await profile.assertAuthenticationCurrent?.(current);
    current.throwIfAborted();
    result = {
      protocol: 'codex-cli',
      status: account ? 'catalog' : 'not-authenticated',
      checkedAt: Date.now(),
      executable: command.executable,
      version,
      ...(account ?? {}),
      models: models.map((model) => ({ id: model.id, name: model.name, availability: 'catalog' })),
      detail: account
        ? 'codex-image-operation-qualification-required'
        : 'codex-auth-reference-required',
    };
  } catch (error) {
    failures.push(
      signal.aborted
        ? signal.reason
        : new CodexCliError(
            error instanceof CodexCliError ? error.code : 'codex-image-discovery-failed',
          ),
    );
  }
  // Join both existing resource owners in order and preserve each failure.
  try {
    await rpc?.close();
  } catch (error) {
    failures.push(error);
  }
  try {
    await profile.cleanup();
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1)
    throw new AggregateError(failures, 'codex-image-catalog-cleanup-failed', {
      cause: failures[0],
    });
  if (!result) throw new CodexCliError('codex-image-discovery-failed');
  return result;
}
