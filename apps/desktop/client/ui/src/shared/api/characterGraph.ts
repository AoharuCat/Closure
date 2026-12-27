import {
  CHARACTER_GRAPH_IPC,
  type CharacterGraphElectronAPI,
} from '@closure/shared-contracts/contracts/character-graph-bridge';
import type {
  CharacterGraphGetDualTrackSnapshotInput,
  CharacterGraphGetDualTrackSnapshotResult,
  ClosureDesktopApi,
} from '@closure/shared-contracts';
import { getDesktopNamespace, toDesktopErrorMessage } from './callDesktop';

type NativeGraphExport = Pick<ClosureDesktopApi['characterGraph'], 'saveCharacterGraphExport'>;

export function bindCharacterGraphExport(): NativeGraphExport | undefined {
  const value = getDesktopNamespace('characterGraph');
  return value && typeof value.saveCharacterGraphExport === 'function'
    ? (value as NativeGraphExport)
    : undefined;
}

export function bindCharacterGraphApi(): CharacterGraphElectronAPI | undefined {
  const value = getDesktopNamespace('characterGraph');
  return value &&
    Object.keys(CHARACTER_GRAPH_IPC).every((k) => typeof Reflect.get(value, k) === 'function')
    ? (value as unknown as CharacterGraphElectronAPI)
    : undefined;
}

export async function characterGraphRead<T>(
  api: CharacterGraphElectronAPI,
  locator: { projectId: string; requestId: string },
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => {
      void api
        .cancelCharacterGraphRead(locator)
        .catch((err) => console.warn('Character graph read cancellation failed', err));
      reject(new DOMException('Character graph read cancelled', 'AbortError'));
    };
    signal.addEventListener('abort', abort, { once: true });
  });
  const readPromise = read();
  void readPromise.catch(() => undefined);
  try {
    const result = await Promise.race([readPromise, cancelled]);
    if (signal.aborted) {
      throw new DOMException('Character graph read cancelled', 'AbortError');
    }
    return result;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

function readDualTrackFn():
  | ((
      input: CharacterGraphGetDualTrackSnapshotInput,
    ) => Promise<CharacterGraphGetDualTrackSnapshotResult>)
  | undefined {
  const cg = (
    getDesktopNamespace('characterGraph') as
      | {
          getDualTrackSnapshot?: (
            i: CharacterGraphGetDualTrackSnapshotInput,
          ) => Promise<CharacterGraphGetDualTrackSnapshotResult>;
        }
      | undefined
  )?.getDualTrackSnapshot;
  if (typeof cg === 'function') return cg;
  const ws = getDesktopNamespace('worldSimV2')?.getDualTrackCharacterGraphSnapshot;
  return typeof ws === 'function' ? ws : undefined;
}

export const hasDualTrackCharacterGraphApi = (): boolean => typeof readDualTrackFn() === 'function';

export async function getDualTrackSnapshot(
  input: CharacterGraphGetDualTrackSnapshotInput,
): Promise<CharacterGraphGetDualTrackSnapshotResult> {
  const fn = readDualTrackFn();
  if (!fn) return { ok: false, error: 'desktop characterGraph dualTrack bridge unavailable' };
  try {
    return await fn(input);
  } catch (err) {
    return { ok: false, error: toDesktopErrorMessage(err) };
  }
}
