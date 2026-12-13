import './bootstrap/privateProfile';
import { app, protocol } from 'electron';
import {
  ordinaryAppInstanceAcquired,
  captureOrdinaryGlobalMaterialStartup,
} from './bootstrap/ordinaryGlobalMaterialStartup';
import { admitOrdinaryIdentityStartup } from './bootstrap/identityMigrationStartup';

// Defer business imports until the private path admission has executed.
if (ordinaryAppInstanceAcquired) {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: 'closure-studio',
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
  ]);
  void (async () => {
    await admitOrdinaryIdentityStartup();
    captureOrdinaryGlobalMaterialStartup();
    await import('./index');
  })().catch((error) => {
    // No business logger/DB fallback on rejected migration admission.
    console.error(error);
    app.exit(1);
  });
} else app.exit(0);
