import type {
  ImageStudioRequest,
  StudioWireResult,
} from '@closure/shared-contracts/contracts/image-studio';

export function imageStudioAvailable(): boolean {
  return typeof window.closureDesktop?.imageStudio?.request === 'function';
}
export function requestImageStudio(input: ImageStudioRequest): Promise<StudioWireResult> {
  const api = window.closureDesktop?.imageStudio;
  if (!api)
    return Promise.resolve({
      ok: false,
      error: { code: 'unavailable', message: 'Studio host unavailable' },
    });
  return api.request(input);
}
