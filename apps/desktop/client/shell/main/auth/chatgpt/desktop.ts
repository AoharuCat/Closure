import { ChatGPTStore } from './store';
import { createChatGPTService } from './service';
import { createPiChatGPTOAuthDriver } from './piOAuth';
import { createChatGPTOIDCVerifier } from './oidc';
import {
  decryptSecretBuffer,
  encryptSecretBuffer,
  isStrongOsEncryptionAvailable,
} from '@closure/shell-core/security/strictSecretVault';
import type { ChatGPTSecretCodec, ChatGPTStoreOwnership } from './types';

/** Platform-backed codec only via unified StrictSecretVault. Linux plaintext backends are rejected. */
export function createDesktopChatGPTCodec(): ChatGPTSecretCodec {
  return {
    available: () => isStrongOsEncryptionAvailable(),
    encrypt: (plaintext) => encryptSecretBuffer(plaintext),
    decrypt: (ciphertext) => decryptSecretBuffer(ciphertext),
  };
}

/** Root must provide the selected profile's exclusive owner and private-directory guard. */
export function createDesktopChatGPTService(options: {
  directory: string;
  ownership: ChatGPTStoreOwnership;
  fetch: typeof fetch;
  openExternal(url: string): Promise<void>;
}) {
  const store = new ChatGPTStore(options.directory, createDesktopChatGPTCodec(), options.ownership);
  return createChatGPTService({
    store,
    fetch: options.fetch,
    openExternal: options.openExternal,
    oauth: createPiChatGPTOAuthDriver(options),
    oidc: createChatGPTOIDCVerifier(options.fetch),
  });
}
