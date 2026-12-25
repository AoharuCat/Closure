import type {
  ImageStudioRequest,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';
import { getDesktopNamespace, hasDesktopMethod } from './callDesktop';

export function imageStudioAvailable(): boolean {
  return hasDesktopMethod('imageStudio', 'request');
}
export function requestImageStudio(input: ImageStudioRequest): Promise<StudioWireResult> {
  const api = getDesktopNamespace('imageStudio');
  if (!api || typeof api.request !== 'function')
    return Promise.resolve({
      ok: false,
      error: { code: 'unavailable', message: 'Studio host unavailable' },
    });
  return api.request(input);
}
