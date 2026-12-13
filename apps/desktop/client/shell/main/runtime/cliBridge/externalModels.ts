import type { PiInvocationCarrier } from '@closure/shared-contracts';
import type { NativeExternalTurn } from './nativeExternalTurn';
export const EXTERNAL_MODELS = Symbol('closure.external-models');
export interface NativeExternalModels {
  [EXTERNAL_MODELS]?: (carrier: PiInvocationCarrier) => NativeExternalTurn | undefined;
}
