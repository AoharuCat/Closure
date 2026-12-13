import type { WindowMaterialState } from '@closure/shared-contracts';
import { callDesktopFallback, subscribeDesktopEvent } from './callDesktop';

export const defaultWindowMaterialState = (): WindowMaterialState => ({
  platform: 'unknown',
  options: ['auto', 'none'],
  effective: 'none',
  systemReducedTransparency: false,
});

export const getWindowMaterialState = (): Promise<WindowMaterialState> =>
  callDesktopFallback('system', 'getWindowMaterialState', defaultWindowMaterialState);

export const subscribeWindowMaterial = (
  callback: (state: WindowMaterialState) => void,
): (() => void) => subscribeDesktopEvent('system', 'onWindowMaterialChanged', callback);
