import { app } from 'electron';
import { resolveRegistryStateRoot } from '@closure/storage-engine/db/registryStateRoot';
import {
  captureGlobalMaterialStartup,
  type GlobalMaterialStartup,
} from './globalMaterialFirstRelease';

// Loaded immediately after privateProfile and before business imports. Only
// builtins, Electron's path resolver and the pure registry resolver precede the
// actual physical creation. A capture failure keeps global admission unavailable.
export const ordinaryAppInstanceAcquired = app.requestSingleInstanceLock();
export let ordinaryGlobalMaterialStartup: GlobalMaterialStartup = Object.freeze({
  openOwner: () => Promise.reject(new Error('global-material-startup-not-admitted')),
});
let captured = false;

/** Called only after identity admission; retain the original physical capture. */
export function captureOrdinaryGlobalMaterialStartup(): void {
  if (!ordinaryAppInstanceAcquired) throw new Error('global-material-startup-secondary-instance');
  if (captured) return;
  try {
    ordinaryGlobalMaterialStartup = captureGlobalMaterialStartup(
      resolveRegistryStateRoot(),
      app.getPath('userData'),
    );
  } catch (error) {
    ordinaryGlobalMaterialStartup = Object.freeze({ openOwner: () => Promise.reject(error) });
  }
  captured = true;
}
