import type { Models } from '@earendil-works/pi-ai';

// Object identity classifies the main HTTP dispatcher; it grants no source or budget authority.
const nativeGatewayModels = new WeakSet<Models>();

export function markNativeGatewayModels<T extends Models>(models: T): T {
  nativeGatewayModels.add(models);
  return models;
}

export function isNativeGatewayModels(models: Models): boolean {
  return nativeGatewayModels.has(models);
}
