import { expect, it } from 'vitest';
import type { NativeDialoguePorts } from '@closure/shared-contracts';
import { createNativeChapterOperation } from '../src/nodes/native-chapter-operation';

// These cases exercise only the domain await/cancellation boundary. Every
// native port is inert; no native completion, zero-read proof or grant is mocked.
const unexpected = async (): Promise<never> => {
  throw new Error('unexpected native dispatch');
};
const ports: NativeDialoguePorts = {
  proposeNativeAtlasSync: unexpected,
  prepareNativeAtlasSyncReviewChild: unexpected,
  completeNativeAtlasSyncReview: unexpected,
  readNativeAtlasSyncReview: unexpected,
  applyNativeAtlasSync: unexpected,
  runNativeTurn: unexpected,
  runNativeChild: unexpected,
  runNativeCard: unexpected,
  sealCardRun: unexpected,
  cancelCardRuns: unexpected,
  recordExternalTurn: unexpected,
  supportsNativeModel: unexpected,
  isProjectNativeActive: unexpected,
  runNativeOneShot: unexpected,
  cancelNativeRun: unexpected,
};
function gate<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
function operation(signal: AbortSignal) {
  return createNativeChapterOperation({
    ports,
    projectPath: process.cwd(),
    parentSessionId: 'boundary-only',
    artifacts: {},
    resuming: false,
    control: { abort: signal },
  });
}
it('ACQ5 prepared read dispatch starts before await and a cancelled late result cannot complete it', async () => {
  const abort = new AbortController(),
    native = operation(abort.signal);
  const entered = gate<void>(),
    response = gate<{ title: string; output: string }>();
  const pending = native.runResearchArchivePreparedRead('query_arc', {}, async () => {
    entered.release();
    return response.promise;
  });
  const refused = expect(pending).rejects.toThrow('owned cancellation');
  await entered.promise;
  abort.abort(new Error('owned cancellation'));
  response.release({ title: 'query_arc', output: 'late result' });
  await refused;
  await expect(
    native.runResearchArchivePreparedRead('query_arc', {}, async () => ({
      title: 'query_arc',
      output: 'later result',
    })),
  ).rejects.toThrow('owned cancellation');
});
it('ACQ5 default preparation does not complete after cancellation during its actual await', async () => {
  const abort = new AbortController(),
    native = operation(abort.signal);
  const entered = gate<void>(),
    response = gate<{ intervals: []; stagnantArcs: []; degradedReasons: string[] }>();
  const pending = native.prepareResearchArchiveAmmo({ episodeId: 'ep' }, async () => {
    entered.release();
    return response.promise;
  });
  const refused = expect(pending).rejects.toThrow('owned cancellation');
  await entered.promise;
  abort.abort(new Error('owned cancellation'));
  response.release({
    intervals: [],
    stagnantArcs: [],
    degradedReasons: ['unqualified test input'],
  });
  await refused;
});
