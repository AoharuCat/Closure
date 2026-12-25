import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { verifyGteArtifacts } from './artifacts';
import { loadGteSession, type GteOrtModule, type GteTokenizerModule } from './gteBackend';
import {
  LocalRerankCleanupError,
  waitForRerank,
  type LocalRerankBackend,
  type LocalRerankSession,
} from '@closure/shell-core/model/localReranker/types';

/** Task9 worker composition: one fixed private artifact set and its already admitted runtime modules. */
export function createVerifiedGteBackend(options: {
  directory: string;
  transformers: GteTokenizerModule;
  ort: GteOrtModule;
  interrupt(reason: unknown): Promise<void>;
}): LocalRerankBackend {
  let retained: LocalRerankSession | undefined;
  let stopping: Promise<void> | undefined;
  const interrupt = (reason: unknown) =>
    (stopping ??= Promise.resolve().then(() => options.interrupt(reason)));
  return {
    async load(signal) {
      if (stopping) throw new Error('GTE exact worker requires replacement');
      if (retained) throw new Error('GTE previous session requires disposal');
      const verified = await verifyGteArtifacts(options.directory, signal);
      const graph = await readFile(path.join(verified.directory, 'onnx/model_quantized.onnx'), {
        signal,
      });
      await verified.assertUnchanged();
      retained = await loadGteSession({
        ...options,
        interrupt,
        directory: verified.directory,
        graph,
        fingerprint: verified.fingerprint,
        signal,
      });
      try {
        await waitForRerank(verified.assertUnchanged(), signal);
        signal.throwIfAborted();
      } catch (error) {
        try {
          await retained.dispose(signal);
          retained = undefined;
        } catch (cleanupError) {
          const errors = [error, cleanupError];
          try {
            await interrupt(cleanupError);
          } catch (stopError) {
            errors.push(stopError);
          }
          throw new LocalRerankCleanupError(errors, 'GTE post-verification cleanup failed');
        }
        throw error;
      }
      const session = retained;
      return {
        ...session,
        async dispose(ownedSignal) {
          await session.dispose(ownedSignal);
          retained = undefined;
        },
      };
    },
  };
}
