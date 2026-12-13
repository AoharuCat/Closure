/**
 * Pure Node zero-Electron observer bus for decrypted/encrypted credential material.
 *
 * Kept intentionally free of `electron` imports so `main/logger.ts` can subscribe
 * at module initialization without pulling Electron into pure-Node test paths.
 */

export type SecretRevealObserver = (secret: string) => void;

const secretRevealObservers = new Set<SecretRevealObserver>();

/**
 * Subscribe to revealed/encrypted secret values so the main-process log
 * sanitizer can scrub non-`sk-` credentials (NovelAI `pst-`, Tavily, proxy
 * passwords, OAuth tokens, etc.) automatically.
 */
export function registerSecretRevealObserver(observer: SecretRevealObserver): () => void {
  secretRevealObservers.add(observer);
  return () => {
    secretRevealObservers.delete(observer);
  };
}

export function notifySecretRevealed(secret: string): void {
  if (!secret || secret.length < 4 || secretRevealObservers.size === 0) return;
  for (const observer of secretRevealObservers) {
    try {
      observer(secret);
    } catch {
      // Observers (e.g., log redactor) must never break credential reads/writes.
    }
  }
}
