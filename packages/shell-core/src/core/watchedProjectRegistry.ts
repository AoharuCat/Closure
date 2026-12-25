/**
 * Tier-0 live sender ↔ watched project association registry.
 * Extracted from `ipc/projectIpc.ts` so `core/nativeProjectAuthority.ts`,
 * `research/`, and `runtime/` can query live project authority without
 * importing `ipc/projectIpc.ts`.
 */
import { normalizeProjectKey } from './pathGuard';
import { clearSenderProjectBootstrapGrants } from './showcaseSenderScope';

/** Structural mirror of Electron's `WebContents` sender handle (zero `electron` import). */
export interface HostSenderHandle {
  readonly id: number;
  once(event: 'destroyed', listener: () => void): unknown;
  isDestroyed(): boolean;
}

/** Main-only live watch identity. A repeated watch always creates a new object. */
export interface SenderWatchedProjectAssociation {
  readonly projectDir: string;
  readonly sender: HostSenderHandle;
}

export interface SenderWatchedProjectRegistration {
  readonly identity: SenderWatchedProjectAssociation;
  liveAssociation: SenderWatchedProjectAssociation | undefined;
}

const watchedProjectDirs = new Set<string>();
const watchedProjectSenders = new Map<number, SenderWatchedProjectRegistration>();
const watchedSenderDestroyBound = new Map<number, HostSenderHandle>();

export function addWatchedProjectDir(projectDir: string): void {
  watchedProjectDirs.add(projectDir);
}

export function deleteWatchedProjectDir(projectDir: string): void {
  watchedProjectDirs.delete(projectDir);
}

export function listWatchedProjectDirs(): string[] {
  return [...watchedProjectDirs];
}

export function clearWatchedProjectDirs(): string[] {
  const snapshot = [...watchedProjectDirs];
  watchedProjectDirs.clear();
  return snapshot;
}

export function hasWatchedProjectDirWithKey(projectPath: string): boolean {
  const key = normalizeProjectKey(projectPath);
  for (const watched of watchedProjectDirs) {
    if (normalizeProjectKey(watched) === key) return true;
  }
  return false;
}

export function registerWatchedProjectSender(
  sender: HostSenderHandle,
  senderId: number,
  projectDir: string,
): SenderWatchedProjectRegistration {
  clearSenderProjectBootstrapGrants(senderId);
  const association = Object.freeze({ projectDir, sender });
  const registration: SenderWatchedProjectRegistration = {
    identity: association,
    liveAssociation: association,
  };
  watchedProjectSenders.set(senderId, registration);
  if (typeof sender.once === 'function' && watchedSenderDestroyBound.get(senderId) !== sender) {
    watchedSenderDestroyBound.set(senderId, sender);
    sender.once('destroyed', () => {
      clearSenderProjectBootstrapGrants(senderId);
      if (watchedSenderDestroyBound.get(senderId) === sender)
        watchedSenderDestroyBound.delete(senderId);
      if (watchedProjectSenders.get(senderId)?.identity.sender === sender)
        watchedProjectSenders.delete(senderId);
    });
  }
  return registration;
}

export function getSenderWatchedProjectRegistration(
  senderId: number,
): SenderWatchedProjectRegistration | undefined {
  return watchedProjectSenders.get(senderId);
}

export function deleteSenderWatchedProjectRegistration(
  senderId: number,
  expected?: SenderWatchedProjectRegistration,
): void {
  if (expected === undefined || watchedProjectSenders.get(senderId) === expected) {
    watchedProjectSenders.delete(senderId);
  }
}

export function clearAllLiveWatchedProjectAssociations(): void {
  for (const registration of watchedProjectSenders.values()) {
    registration.liveAssociation = undefined;
  }
}

export function clearLiveWatchedProjectAssociationsMatching(
  predicate: (projectDir: string) => boolean,
): void {
  for (const registration of watchedProjectSenders.values()) {
    if (registration.liveAssociation && predicate(registration.liveAssociation.projectDir)) {
      registration.liveAssociation = undefined;
    }
  }
}

/** Return the same live object so callers can detect replacement, including A → B → A. */
export function getSenderWatchedProjectAssociation(
  senderId: number,
): SenderWatchedProjectAssociation | undefined {
  const association = watchedProjectSenders.get(senderId)?.liveAssociation;
  return association !== undefined && watchedProjectDirs.has(association.projectDir)
    ? association
    : undefined;
}

/** Opaque registration identity, including inactive registrations. Not live authority. */
export function getSenderWatchedProjectRegistrationIdentity(senderId: number): object | undefined {
  return watchedProjectSenders.get(senderId)?.identity;
}

/** Live watched project directory for `senderId`, or `undefined` if unassociated/unwatched. */
export function getSenderWatchedProjectDir(senderId: number): string | undefined {
  return getSenderWatchedProjectAssociation(senderId)?.projectDir;
}
