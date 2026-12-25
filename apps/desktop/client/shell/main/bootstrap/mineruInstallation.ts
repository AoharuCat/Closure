import type { EmbeddingSettings } from '../model/embeddingSettings';
import type {
  InstalledMineruRuntime,
  MineruLeaseProviderOptions,
} from '../research/mineruLeaseProvider';
import { getLogger } from '@closure/shell-core/logger';

type PreparationObservation = {
  startedAt: bigint;
  pending: boolean;
  sealLogged: boolean;
  modelRevision: string;
  calibrationId: string;
};
type Installation = { runtime?: InstalledMineruRuntime; preparation?: PreparationObservation };

/** Main-only composition. Provisioning and the native registry stay with their owners. */
export function createMainMineruInstallation(
  core: Pick<EmbeddingSettings, 'sharedLocalResources'>,
) {
  let current: Installation | undefined;
  let sealed = false;
  function logPreparation(
    captured: Installation | undefined,
    state: 'begin' | 'end' | 'caught' | 'seal',
    err?: unknown,
  ): void {
    const preparation = captured?.preparation;
    if (!preparation) return;
    const record = {
      phase: 'prepare',
      state,
      elapsedMs: Number(process.hrtime.bigint() - preparation.startedAt) / 1_000_000,
      pending: preparation.pending,
      modelRevision: preparation.modelRevision,
      calibrationId: preparation.calibrationId,
    };
    if (state === 'caught') getLogger().warn({ ...record, err }, 'mineru-installation-preparation');
    else getLogger().info(record, 'mineru-installation-preparation');
  }
  function logPendingSeal(captured: Installation | undefined): void {
    if (!captured?.preparation?.pending || captured.preparation.sealLogged) return;
    captured.preparation.sealLogged = true;
    logPreparation(captured, 'seal');
  }

  return {
    get current(): InstalledMineruRuntime | undefined {
      return current?.runtime;
    },

    async install(
      options: Omit<MineruLeaseProviderOptions, 'resources' | 'assertCurrent'>,
      assertMainCurrent: () => void,
    ): Promise<InstalledMineruRuntime> {
      if (sealed) throw new Error('mineru-main-intake-sealed');
      if (current) throw new Error('mineru-main-runtime-already-installed');
      assertMainCurrent();
      const captured: Installation = {};
      current = captured;
      try {
        const { installMineruDocumentParserRuntime } = await import(
          '../research/mineruLeaseProvider'
        );
        assertMainCurrent();
        if (sealed) throw new Error('mineru-main-intake-sealed');
        if (current !== captured) throw new Error('mineru-main-runtime-not-current');
        const runtime = installMineruDocumentParserRuntime({
          ...options,
          resources: core.sharedLocalResources,
          assertCurrent() {
            assertMainCurrent();
            if (current !== captured) throw new Error('mineru-main-runtime-not-current');
          },
        });
        captured.runtime = runtime;
        captured.preparation = {
          startedAt: process.hrtime.bigint(),
          pending: true,
          sealLogged: false,
          modelRevision: options.manifest.modelRevision,
          calibrationId: options.manifest.calibrationId,
        };
        logPreparation(captured, 'begin');
        await runtime.prepare();
        captured.preparation.pending = false;
        logPreparation(captured, 'end');
        assertMainCurrent();
        if (sealed) throw new Error('mineru-main-intake-sealed');
        if (current !== captured) throw new Error('mineru-main-runtime-not-current');
        return runtime;
      } catch (error) {
        logPreparation(captured, 'caught', error);
        if (captured.preparation) captured.preparation.pending = false;
        // A sealed handle belongs to retire's actual native-drain barrier.
        if (sealed && captured.runtime) throw error;
        if (captured.runtime) {
          try {
            await captured.runtime.close();
          } catch (cleanupError) {
            throw new AggregateError(
              [error, cleanupError],
              'mineru-main-installation-cleanup-incomplete',
              { cause: cleanupError },
            );
          }
        }
        if (current === captured) current = undefined;
        throw error;
      }
    },

    seal(): void {
      sealed = true;
      logPendingSeal(current);
      current?.runtime?.seal();
    },

    /** The actual Main quit/restore barrier supplies its already sealed native
     * registration drain. This is not an owner lookup, stop-waiting or full close.
     * Caller continues reranker/Core/shared teardown only after this resolves. */
    async retire(nativeDrain: Promise<void>): Promise<void> {
      const captured = current;
      sealed = true;
      const failures: unknown[] = [];
      logPendingSeal(captured);
      try {
        captured?.runtime?.seal();
      } catch (error) {
        failures.push(error);
      }
      try {
        await nativeDrain;
      } catch (error) {
        failures.push(error);
      }
      // Native failure must not prevent an attempt to release the retained tree.
      try {
        await captured?.runtime?.close();
      } catch (error) {
        failures.push(error);
      }
      if (failures.length) throw new AggregateError(failures, 'mineru-main-retirement-incomplete');
      if (current === captured) current = undefined;
      sealed = false;
    },
  };
}
