/** WorldSimV2 Renderer API Wrapper (`window.closureDesktop?.worldSimV2`). */
import type { WorldSimV2DesktopApi } from '@closure/shared-contracts';
import { callDesktopFallback, hasDesktopMethod, toDesktopErrorMessage } from './callDesktop';

const BRIDGE_UNAVAILABLE_ERROR = 'desktop worldSimV2 bridge unavailable';

function bindWorldSim<M extends keyof WorldSimV2DesktopApi>(
  method: M,
): NonNullable<WorldSimV2DesktopApi[M]> {
  return ((input: Parameters<NonNullable<WorldSimV2DesktopApi[M]>>[0]) =>
    callDesktopFallback(
      'worldSimV2',
      method,
      (err, unavailable) =>
        ({
          ok: false,
          error: unavailable ? BRIDGE_UNAVAILABLE_ERROR : toDesktopErrorMessage(err),
        }) as never,
      ...([input] as never),
    )) as unknown as NonNullable<WorldSimV2DesktopApi[M]>;
}

export const hasWorldSimV2Bridge = (): boolean =>
  hasDesktopMethod('worldSimV2', 'getDashboardState');

export const getDashboardState = bindWorldSim('getDashboardState');
export const setAutonomyMode = bindWorldSim('setAutonomyMode');
export const runManualTick = bindWorldSim('runManualTick');
export const rollbackLastTick = bindWorldSim('rollbackLastTick');
export const overrideItem = bindWorldSim('overrideItem');
export const getChapterSubtextPacket = bindWorldSim('getChapterSubtextPacket');
export const promoteCharacterToActiveActor = bindWorldSim('promoteCharacterToActiveActor');
export const getDualTrackCharacterGraphSnapshot = bindWorldSim(
  'getDualTrackCharacterGraphSnapshot',
);
export const adoptSandboxToUndercurrent = bindWorldSim('adoptSandboxToUndercurrent');
export const applyStarterPack = bindWorldSim('applyStarterPack');

export const worldSimApi: WorldSimV2DesktopApi = {
  getDashboardState,
  setAutonomyMode,
  runManualTick,
  rollbackLastTick,
  overrideItem,
  getChapterSubtextPacket,
  promoteCharacterToActiveActor,
  getDualTrackCharacterGraphSnapshot,
  adoptSandboxToUndercurrent,
  applyStarterPack,
};
