import { app } from 'electron';
import { join } from 'node:path';
import {
  decryptSecretBuffer,
  encryptSecretBuffer,
  isStrongOsEncryptionAvailable,
} from '@closure/shell-core/security/strictSecretVault';
import { createCodexManagedAuthService, type CodexManagedAuthService } from '@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuth';
import {
  createCodexDedicatedLoginService,
  type CodexDedicatedLoginService,
  type CodexLoginConnectionPort,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedLogin';

let managedAuth: CodexManagedAuthService | undefined;
let dedicatedLogin: CodexDedicatedLoginService | undefined;
let connections: CodexLoginConnectionPort | undefined;
const codec = {
  available: () => isStrongOsEncryptionAvailable(),
  encrypt: (plaintext: string) => encryptSecretBuffer(plaintext),
  decrypt: (ciphertext: Buffer) => decryptSecretBuffer(ciphertext),
};

/** Resolve only for managed login, after the private App profile is selected. */
export function getDesktopCodexManagedAuth(): CodexManagedAuthService {
  managedAuth ??= createCodexManagedAuthService({
    directory: join(app.getPath('userData'), 'codex-managed-auth'),
    codec,
  });
  return managedAuth;
}

export function installDesktopCodexLoginConnections(port: CodexLoginConnectionPort): void {
  if (connections && connections !== port) throw new Error('codex-login-invalid-operation');
  connections = port;
}

/** Account source resolution and explicit sign-in share this main-only owner. */
export function getDesktopCodexDedicatedLogin(): CodexDedicatedLoginService {
  if (!connections) throw new Error('codex-login-invalid-operation');
  dedicatedLogin ??= createCodexDedicatedLoginService({
    directory: join(app.getPath('userData'), 'codex-dedicated-auth'),
    codec,
    managedAuth: getDesktopCodexManagedAuth,
    connections,
  });
  return dedicatedLogin;
}

export function closeDesktopCodexDedicatedLogin(): Promise<void> | undefined {
  return dedicatedLogin?.close();
}
