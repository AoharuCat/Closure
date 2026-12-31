import {
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  writeSync,
  type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import type { GlobalMaterialLibraryStatus } from '@closure/shared-contracts';
import type { IpcMainInvokeEvent } from 'electron';
import { captureCurrentMainFrame } from '../security/guardedIpc';
import { resolveRegistryStateRoot } from '@closure/storage-engine/db/registryStateRoot';
import type {
  GlobalMaterialOwnerRuntime,
  GlobalMaterialRoots,
} from '../runtime/piDurable/globalMaterialOwner';
import { recoverGlobalMaterialLibrary } from './globalMaterialRecovery';

// This is a negative expectation only. Neither its contents nor a previous
// process's reservation can authorize enrollment or resolve an old receipt.
const EXPECTED_JOURNAL = 'global-material-native-journal.expected';
const RELEASE_ID = 'closure-global-materials-native-v1';

export interface GlobalMaterialStartup {
  openOwner(): Promise<GlobalMaterialOwnerRuntime>;
  getGlobalLibraryStatus?(
    event: IpcMainInvokeEvent,
    native: GlobalMaterialAuthorNative,
    readers: GlobalMaterialLegacyReaders,
  ): GlobalMaterialLibraryStatus;
  initializeGlobalLibrary?(
    event: IpcMainInvokeEvent,
    snapshotKey: string,
    native: GlobalMaterialInitializationNative,
    assertScopeCurrent: () => void,
    readers: GlobalMaterialLegacyReaders,
  ): Promise<GlobalMaterialOwnerRuntime>;
  recoverGlobalLibrary?(
    event: IpcMainInvokeEvent,
    native: GlobalMaterialInitializationNative,
    assertScopeCurrent: () => void,
    readers: GlobalMaterialLegacyReaders,
  ): Promise<GlobalMaterialOwnerRuntime>;
  /** Main supplies the native module after the pre-business startup capture. */
  openOwnerForAuthor?(
    event: IpcMainInvokeEvent,
    native: GlobalMaterialAuthorNative,
    assertAuthorScopeCurrent: () => void,
  ): Promise<GlobalMaterialOwnerRuntime>;
}

type GlobalMaterialAuthorNative = Pick<
  typeof import('../runtime/piDurable/globalMaterialOwner'),
  | 'captureGlobalMaterialLegacyAdoptionQualification'
  | 'adoptGlobalMaterialOwner'
  | 'readGlobalMaterialOwnerBinding'
>;
type GlobalMaterialLegacyReaders = Pick<
  typeof import('./globalMaterialLegacyState'),
  | 'assertNoGlobalMaterialJournal'
  | 'globalMaterialLegacyStatus'
  | 'readGlobalMaterialLegacySnapshot'
>;
type GlobalMaterialInitializationNative = GlobalMaterialAuthorNative &
  Pick<
    typeof import('../runtime/piDurable/globalMaterialOwner'),
    | 'captureGlobalMaterialAuthorInitializationQualification'
    | 'initializeGlobalMaterialOwnerForAuthor'
    | 'openGlobalMaterialOwner'
  >;
async function validateOrClose(
  owner: GlobalMaterialOwnerRuntime,
  validate: () => void,
  message: string,
): Promise<GlobalMaterialOwnerRuntime> {
  try {
    validate();
    return owner;
  } catch (error) {
    return closeOwnerAfterValidationFailure(owner, error, message);
  }
}
async function closeOwnerAfterValidationFailure(
  owner: GlobalMaterialOwnerRuntime,
  error: unknown,
  message: string,
): Promise<never> {
  try {
    await owner.closeForMaintenance();
  } catch (closeError) {
    throw new AggregateError([error, closeError], message, { cause: closeError });
  }
  throw error;
}
const recoveryRequired = (error: unknown, fallback = 'global-material-owner-unavailable') => ({
  state: 'recovery-required' as const,
  message: error instanceof Error ? error.message : fallback,
});
function captureAuthorFrame(event: IpcMainInvokeEvent): () => void {
  const captured = captureCurrentMainFrame(event);
  return () => {
    captured.assertCurrent();
    if (event.sender !== captured.sender) throw new Error('native IPC: untrusted-frame');
  };
}
function captureScopedAuthor(
  event: IpcMainInvokeEvent,
  assertScopeCurrent: () => void,
): () => void {
  const assertFrame = captureAuthorFrame(event);
  const assertCurrent = () => {
    assertFrame();
    assertScopeCurrent();
  };
  assertCurrent();
  return assertCurrent;
}

function noLinks(value: string): void {
  for (let current = path.resolve(value); ; ) {
    try {
      if (lstatSync(current).isSymbolicLink())
        throw new Error('global-material-startup-link-substitution');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}
function present(value: string): boolean {
  try {
    lstatSync(value);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return false;
  }
}
function identity(info: BigIntStats): string {
  if (info.ino <= 0n || info.birthtimeNs <= 0n)
    throw new Error('global-material-startup-physical-identity-unavailable');
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}
function witness(value: string, directory: boolean): string {
  noLinks(value);
  const info = lstatSync(value, { bigint: true });
  if (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1n)
    throw new Error('global-material-startup-physical-kind-mismatch');
  return `${path.normalize(realpathSync.native(value))}:${identity(info)}`;
}
function assertWitness(value: string, directory: boolean, expected: string): void {
  if (witness(value, directory) !== expected)
    throw new Error('global-material-startup-physical-drift');
}
/** Retain ordinary directory creation/existing ancestry before any async open. */
function captureOrdinaryDirectory(value: string): () => void {
  const chain: string[] = [];
  for (let current = path.resolve(value); ; ) {
    chain.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const retained = chain.map((directory) => {
    noLinks(directory);
    try {
      if (!present(directory)) mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    return { directory, expected: witness(directory, true) };
  });
  return () => {
    for (const { directory, expected } of retained) assertWitness(directory, true, expected);
  };
}
/** Project missing suffixes from the nearest real ancestor, including 8.3 aliases. */
function projectedCanonical(value: string): string {
  let current = path.resolve(value);
  const suffix: string[] = [];
  for (;;) {
    try {
      let canonical = path.join(realpathSync.native(current), ...suffix);
      if (process.platform === 'win32') {
        canonical = canonical
          .replace(/^\\\\\?\\UNC\\/i, '\\\\')
          .replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
      }
      return path.normalize(canonical);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}
function assertSeparate(namespace: string, userDataRoot: string): void {
  const left = projectedCanonical(namespace),
    right = projectedCanonical(userDataRoot);
  const within = (p: string, c: string) => {
    const rel = path.relative(p, c);
    return (
      rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`))
    );
  };
  if (within(left, right) || within(right, left))
    throw new Error('global-material-startup-expectation-not-separate');
}

function assertOrdinaryRegistry(
  registryStateRoot: string,
  resolvedRegistryStateRoot: string,
): void {
  if (projectedCanonical(registryStateRoot) !== projectedCanonical(resolvedRegistryStateRoot))
    throw new Error('global-material-startup-registry-root-mismatch');
  // Canonical spelling is case-preserving. Existing roots must also be the
  // same physical directory; Windows can have case-sensitive directories.
  const capturedExists = present(registryStateRoot),
    resolvedExists = present(resolvedRegistryStateRoot);
  if (
    capturedExists !== resolvedExists ||
    (capturedExists &&
      witness(registryStateRoot, true) !== witness(resolvedRegistryStateRoot, true))
  )
    throw new Error('global-material-startup-registry-root-mismatch');
}

/** Persist an exclusive negative reservation; failure deliberately leaves it. */
function persistExpectation(
  userDataRoot: string,
  hint: string,
  namespace: string,
  existing?: string,
): string {
  assertSeparate(namespace, userDataRoot);
  noLinks(userDataRoot);
  mkdirSync(userDataRoot, { recursive: true, mode: 0o700 });
  assertSeparate(namespace, userDataRoot);
  const userDataWitness = witness(userDataRoot, true);
  noLinks(hint);
  const descriptor = openSync(hint, existing === undefined ? 'wx' : 'r+', 0o600);
  try {
    const openedInfo = fstatSync(descriptor, { bigint: true });
    if (!openedInfo.isFile() || openedInfo.nlink !== 1n)
      throw new Error('global-material-startup-physical-kind-mismatch');
    const opened = identity(openedInfo);
    const before = witness(hint, false);
    if (!before.endsWith(`:${opened}`) || (existing !== undefined && before !== existing))
      throw new Error('global-material-startup-reservation-replaced');
    if (existing === undefined)
      writeSync(descriptor, 'native journal expected; absence requires recovery\n');
    // Existence after an earlier failed flush is not successful persistence.
    fsyncSync(descriptor);
    assertSeparate(namespace, userDataRoot);
    assertWitness(userDataRoot, true, userDataWitness);
    const expected = witness(hint, false);
    if (!expected.endsWith(`:${opened}`))
      throw new Error('global-material-startup-reservation-replaced');
    return expected;
  } finally {
    closeSync(descriptor);
  }
}

/**
 * Called synchronously before ordinary registry/log/material initialization.
 * Only this process's successful nonrecursive mkdir of the application namespace
 * yields a capability. An EEXIST race belongs to existing-only recovery.
 */
export function captureGlobalMaterialStartup(
  registryStateRoot: string,
  userDataRoot: string,
): GlobalMaterialStartup {
  if (!path.isAbsolute(registryStateRoot) || !path.isAbsolute(userDataRoot))
    throw new Error('global-material-startup-root-not-absolute');
  const namespace = path.dirname(registryStateRoot);
  const roots: GlobalMaterialRoots = {
    registryStateRoot,
    materialsRoot: path.join(namespace, 'materials'),
  };
  const hint = path.join(userDataRoot, EXPECTED_JOURNAL);
  assertSeparate(namespace, userDataRoot);
  noLinks(namespace);
  noLinks(registryStateRoot);
  noLinks(hint);
  assertOrdinaryRegistry(registryStateRoot, resolveRegistryStateRoot());
  const retainedRegistryWitness = present(registryStateRoot)
    ? witness(registryStateRoot, true)
    : undefined;
  const initiallyExpected = present(hint);
  const readRootWitnesses = () => ({
    namespace: witness(namespace, true),
    registry: witness(registryStateRoot, true),
    materials: witness(roots.materialsRoot, true),
  });
  // Capture an existing physical candidate before ordinary initialization. A
  // later appearing journal/root never becomes this process's adoption input.
  const existingCandidate = (() => {
    if (initiallyExpected) return undefined;
    try {
      const journal = path.join(
        registryStateRoot,
        'native',
        'global-materials',
        'pi-durable.sqlite',
      );
      return { journal, ...readRootWitnesses(), journalWitness: witness(journal, false) };
    } catch {
      return undefined;
    } // Existing-only opening still reports its original refusal.
  })();

  // Existing roots are retained for the separately authorized explicit new-identity action.
  const legacyRoots = (() => {
    try {
      return readRootWitnesses();
    } catch {
      return undefined;
    }
  })();
  // Only an existing physical candidate needs this ordinary directory. Its
  // identity and existing ancestry must precede the adoption async gap.
  const assertAdoptionUserDataCurrent =
    existingCandidate === undefined && legacyRoots === undefined
      ? undefined
      : captureOrdinaryDirectory(userDataRoot);
  let assertCreationCurrent: (() => void) | undefined;
  if (!present(hint)) {
    const parent = path.dirname(namespace);
    const assertParent = parent !== namespace ? captureOrdinaryDirectory(parent) : undefined;
    noLinks(namespace);
    let created = false;
    try {
      mkdirSync(namespace, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (created) {
      assertParent?.();
      const namespaceWitness = witness(namespace, true);
      assertSeparate(namespace, userDataRoot);
      const hintWitness = persistExpectation(userDataRoot, hint, namespace);
      noLinks(registryStateRoot);
      assertWitness(namespace, true, namespaceWitness);
      const tryMkdir = (dir: string) => {
        try {
          mkdirSync(dir, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      };
      tryMkdir(registryStateRoot);
      const registryWitness = witness(registryStateRoot, true);
      noLinks(roots.materialsRoot);
      assertWitness(namespace, true, namespaceWitness);
      tryMkdir(roots.materialsRoot);
      const materialsWitness = witness(roots.materialsRoot, true);
      const userDataWitness = witness(userDataRoot, true);
      assertCreationCurrent = () => {
        assertParent?.();
        assertSeparate(namespace, userDataRoot);
        assertWitness(namespace, true, namespaceWitness);
        assertWitness(registryStateRoot, true, registryWitness);
        assertWitness(roots.materialsRoot, true, materialsWitness);
        assertWitness(userDataRoot, true, userDataWitness);
        assertWitness(hint, false, hintWitness);
      };
      assertCreationCurrent();
    }
  }

  let opening: Promise<GlobalMaterialOwnerRuntime> | undefined;
  let adoption: Promise<GlobalMaterialOwnerRuntime> | undefined;
  let recovery: Promise<GlobalMaterialOwnerRuntime> | undefined;
  let adoptionExpectation: { hint: string } | undefined;
  let adoptedOwner: GlobalMaterialOwnerRuntime | undefined;
  let availableOwner: GlobalMaterialOwnerRuntime | undefined;
  let openingError: unknown;
  let adoptionError: unknown;
  let assertAdoptedOwnerCurrent: (() => void) | undefined;
  let legacyInitialization: { snapshotKey: string; assertCurrent(): void } | undefined;
  let existingBindingMissing = false;
  const assertRootsWitness = (ns: string, reg: string, mat: string) => {
    assertOrdinaryRegistry(registryStateRoot, resolveRegistryStateRoot());
    assertSeparate(namespace, userDataRoot);
    assertWitness(namespace, true, ns);
    assertWitness(registryStateRoot, true, reg);
    assertWitness(roots.materialsRoot, true, mat);
  };
  const assertCandidateCurrent = () => {
    if (!existingCandidate || initiallyExpected || assertCreationCurrent)
      throw new Error('global-material-existing-adoption-unavailable');
    assertRootsWitness(
      existingCandidate.namespace,
      existingCandidate.registry,
      existingCandidate.materials,
    );
    assertWitness(existingCandidate.journal, false, existingCandidate.journalWitness);
    assertAdoptionUserDataCurrent?.();
    if (!adoptionExpectation) {
      if (present(hint)) throw new Error('global-material-existing-adoption-recovery-required');
    } else assertWitness(hint, false, adoptionExpectation.hint);
  };
  const assertLegacyRootsCurrent = () => {
    if (!legacyRoots || assertCreationCurrent)
      throw new Error('global-material-legacy-not-initializable');
    assertRootsWitness(legacyRoots.namespace, legacyRoots.registry, legacyRoots.materials);
    assertAdoptionUserDataCurrent?.();
  };
  const readLegacy = (readers: GlobalMaterialLegacyReaders) => {
    assertLegacyRootsCurrent();
    return readers.readGlobalMaterialLegacySnapshot(roots);
  };
  const assertLegacyAbsent = (readers: GlobalMaterialLegacyReaders) => {
    if (initiallyExpected || present(hint))
      throw new Error('global-material-legacy-expected-journal-recovery-required');
    readers.assertNoGlobalMaterialJournal(roots);
  };
  const startup: GlobalMaterialStartup = {
    getGlobalLibraryStatus(event, native, readers) {
      captureAuthorFrame(event)();
      const readyOrFailed = (check: () => void): GlobalMaterialLibraryStatus => {
        try {
          check();
          return { state: 'ready' };
        } catch (error) {
          return recoveryRequired(error, String(error));
        }
      };
      if (adoptedOwner !== undefined)
        return readyOrFailed(() => {
          assertAdoptedOwnerCurrent!();
          adoptedOwner!.captureReadWitness().assertCurrent();
        });
      if (availableOwner !== undefined)
        return readyOrFailed(() => availableOwner!.captureReadWitness().assertCurrent());
      if (adoption !== undefined) return recoveryRequired(adoptionError);
      try {
        native.readGlobalMaterialOwnerBinding();
        return recoveryRequired(openingError);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const allowMissing =
          msg === 'global-material-expected-journal-missing' && !initiallyExpected;
        const allowUnbound =
          msg === 'global-material-binding-missing' && existingCandidate !== undefined;
        if (!allowMissing && !allowUnbound)
          return recoveryRequired(openingError instanceof Error ? openingError : error, msg);
      }
      if (existingCandidate !== undefined) {
        if (opening !== undefined && !existingBindingMissing) return recoveryRequired(openingError);
        return readyOrFailed(() => {
          assertCandidateCurrent();
          native.captureGlobalMaterialLegacyAdoptionQualification(event, { roots }).assertCurrent();
        });
      }
      return readers.globalMaterialLegacyStatus(() => {
        assertLegacyAbsent(readers);
        return readLegacy(readers);
      });
    },
    recoverGlobalLibrary(event, native, assertScopeCurrent, readers) {
      const assertAuthorCurrent = captureScopedAuthor(event, assertScopeCurrent);
      if (recovery !== undefined)
        return recovery.then((owner) => {
          assertAuthorCurrent();
          assertAdoptedOwnerCurrent?.();
          owner.captureReadWitness().assertCurrent();
          return owner;
        });
      if (
        adoptedOwner !== undefined ||
        availableOwner !== undefined ||
        startup.getGlobalLibraryStatus!(event, native, readers).state !== 'recovery-required'
      )
        throw new Error('global-material-recovery-not-required');
      const persist = (keep: boolean) =>
        persistExpectation(
          userDataRoot,
          hint,
          namespace,
          keep && present(hint) ? witness(hint, false) : undefined,
        );
      const pending = recoverGlobalMaterialLibrary({
        event,
        roots,
        userDataRoot,
        hintPath: hint,
        native,
        assertAuthorCurrent,
        persistExpectation: persist,
        assertHintWitness: (expected) => assertWitness(hint, false, expected),
      }).then(({ owner, hintWitness }) => {
        const rec = readRootWitnesses();
        adoptedOwner = availableOwner = owner;
        opening = Promise.resolve(owner);
        adoption = legacyInitialization = openingError = adoptionError = undefined;
        existingBindingMissing = false;
        assertAdoptedOwnerCurrent = () => {
          assertRootsWitness(rec.namespace, rec.registry, rec.materials);
          assertWitness(hint, false, hintWitness);
        };
        return owner;
      });
      recovery = pending;
      const done = () => {
        if (recovery === pending) recovery = undefined;
      };
      void pending.then(done, done);
      return pending;
    },
    initializeGlobalLibrary(event, snapshotKey, native, assertScopeCurrent, readers) {
      const assertAuthorCurrent = captureScopedAuthor(event, assertScopeCurrent);
      if (adoptedOwner !== undefined) throw new Error('global-material-legacy-not-initializable');
      if (legacyInitialization !== undefined && adoption !== undefined) {
        if (snapshotKey !== legacyInitialization.snapshotKey)
          throw new Error('global-material-legacy-stale-preview');
        legacyInitialization.assertCurrent();
        return adoption.then((owner) => {
          assertAuthorCurrent();
          legacyInitialization!.assertCurrent();
          owner.captureReadWitness().assertCurrent();
          return owner;
        });
      }
      assertLegacyAbsent(readers);
      const snapshot = readLegacy(readers);
      if (snapshot.snapshotKey !== snapshotKey)
        throw new Error('global-material-legacy-stale-preview');
      let expected: string | undefined;
      const assertStateCurrent = () => {
        assertLegacyRootsCurrent();
        if (readLegacy(readers).snapshotKey !== snapshot.snapshotKey)
          throw new Error('global-material-legacy-stale-preview');
        if (expected === undefined) assertLegacyAbsent(readers);
        else assertWitness(hint, false, expected);
      };
      const assertCurrent = () => {
        assertAuthorCurrent();
        assertStateCurrent();
      };
      const qualification = native.captureGlobalMaterialAuthorInitializationQualification(event, {
        roots,
        assertInitialBindingCurrent: assertCurrent,
      });
      legacyInitialization = { snapshotKey, assertCurrent };
      adoption = (async () => {
        assertCurrent();
        expected = persistExpectation(userDataRoot, hint, namespace);
        assertCurrent();
        const owner = await native.initializeGlobalMaterialOwnerForAuthor(qualification, {
          roots,
          assertInitialBindingCurrent: assertCurrent,
        });
        try {
          assertCurrent();
          owner.captureReadWitness().assertCurrent();
        } catch (error) {
          return closeOwnerAfterValidationFailure(
            owner,
            error,
            'global material initialization validation and close failed',
          );
        }
        adoptedOwner = owner;
        // Later independent intake can change registry rows and close the initiating window.
        // Ordinary owner lifetime retains physical roots/hint, not old author/row authority.
        assertAdoptedOwnerCurrent = () => {
          assertLegacyRootsCurrent();
          assertWitness(hint, false, expected!);
        };
        opening = Promise.resolve(owner);
        return owner;
      })().catch((error) => {
        adoptionError = error;
        throw error;
      });
      return adoption.then((owner) => {
        assertAuthorCurrent();
        assertCurrent();
        return owner;
      });
    },
    openOwner() {
      if (adoptedOwner !== undefined) {
        const owner = adoptedOwner;
        return Promise.resolve().then(() => {
          assertAdoptedOwnerCurrent!();
          owner.captureReadWitness().assertCurrent();
          return owner;
        });
      }
      // Cache rejection too: a failed enrollment is never retried as fresh.
      opening ??= (async () => {
        assertOrdinaryRegistry(registryStateRoot, resolveRegistryStateRoot());
        const native = await import('../runtime/piDurable/globalMaterialOwner');
        assertOrdinaryRegistry(registryStateRoot, resolveRegistryStateRoot());
        if (assertCreationCurrent !== undefined) {
          const assertCreated = assertCreationCurrent;
          const assertInitialBindingCurrent = () => {
            assertOrdinaryRegistry(registryStateRoot, resolveRegistryStateRoot());
            assertCreated();
          };
          const qualification = native.captureGlobalMaterialBootstrapQualification(
            {
              kind: 'first-native-owner-release',
              releaseId: RELEASE_ID,
              assertNoPriorNativeOwner: assertInitialBindingCurrent,
            },
            { roots },
          );
          const owner = await native.bootstrapGlobalMaterialOwner(qualification, {
            roots,
            assertInitialBindingCurrent,
          });
          return validateOrClose(
            owner,
            assertInitialBindingCurrent,
            'global material enrollment validation and close failed',
          );
        }
        // The public default-registry reader alone follows a committed content
        // relocation. Refuse a different registry resolver before that read, then
        // bind the returned metadata to our retained physical registry root.
        assertOrdinaryRegistry(
          registryStateRoot,
          native.resolveGlobalMaterialRoots().registryStateRoot,
        );
        const registryWitness = witness(registryStateRoot, true);
        if (retainedRegistryWitness !== undefined && registryWitness !== retainedRegistryWitness)
          throw new Error('global-material-startup-physical-drift');
        let binding;
        try {
          binding = native.readGlobalMaterialOwnerBinding();
        } catch (error) {
          existingBindingMissing =
            error instanceof Error && error.message === 'global-material-binding-missing';
          throw error;
        }
        assertWitness(registryStateRoot, true, registryWitness);
        const resourceRoots = native.qualifiedGlobalMaterialRoots(binding, roots);
        if (
          resourceRoots.registryStateRoot !== path.normalize(realpathSync.native(registryStateRoot))
        )
          throw new Error('global-material-startup-registry-root-mismatch');
        // Existing native truth is independently qualified first. The hint adds
        // only a negative expectation before the owner is exposed to new work.
        const expected = persistExpectation(
          userDataRoot,
          hint,
          namespace,
          present(hint) ? witness(hint, false) : undefined,
        );
        const userDataWitness = witness(userDataRoot, true);
        const owner = await native.openGlobalMaterialOwner(binding, { roots: resourceRoots });
        return validateOrClose(
          owner,
          () => {
            assertOrdinaryRegistry(registryStateRoot, resolveRegistryStateRoot());
            assertSeparate(namespace, userDataRoot);
            assertWitness(registryStateRoot, true, registryWitness);
            assertWitness(userDataRoot, true, userDataWitness);
            assertWitness(hint, false, expected);
          },
          'global material startup validation and close failed',
        );
      })().then(
        (owner) => {
          availableOwner = owner;
          return owner;
        },
        (error) => {
          openingError = error;
          throw error;
        },
      );
      return opening;
    },
    openOwnerForAuthor(event, native, assertAuthorScopeCurrent) {
      const assertAuthorCurrent = captureScopedAuthor(event, assertAuthorScopeCurrent);
      assertOrdinaryRegistry(registryStateRoot, resolveRegistryStateRoot());
      let unbound = false;
      try {
        native.readGlobalMaterialOwnerBinding();
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'global-material-binding-missing')
          throw error;
        unbound = true;
      }
      if (!unbound)
        return (adoption ?? startup.openOwner()).then((owner) => {
          assertAuthorCurrent();
          if (adoption !== undefined) assertAdoptedOwnerCurrent?.();
          owner.captureReadWitness().assertCurrent();
          return owner;
        });
      assertCandidateCurrent();
      const qualification = native.captureGlobalMaterialLegacyAdoptionQualification(event, {
        roots,
      });
      // openOwner remains existing-only, and its rejected fresh enrollment can
      // never flow into this path. Only its precise missing-binding refusal can.
      const ordinary = startup.openOwner();
      const ready = ordinary.then(
        () => {
          throw new Error('global-material-existing-adoption-not-unbound');
        },
        (error) => {
          if (!existingBindingMissing) throw error;
        },
      );
      const pending = ready.then(() => {
        assertAuthorCurrent();
        assertCandidateCurrent();
        adoption ??= (async () => {
          qualification.assertCurrent();
          const expected = persistExpectation(userDataRoot, hint, namespace);
          adoptionExpectation = { hint: expected };
          const assertInitialBindingCurrent = () => {
            assertAuthorCurrent();
            assertCandidateCurrent();
          };
          assertInitialBindingCurrent();
          const owner = await native.adoptGlobalMaterialOwner(qualification, {
            roots,
            assertInitialBindingCurrent,
          });
          return validateOrClose(
            owner,
            () => {
              assertInitialBindingCurrent();
              adoptedOwner = owner;
              assertAdoptedOwnerCurrent = assertCandidateCurrent;
              opening = Promise.resolve(owner);
            },
            'global material adoption validation and close failed',
          );
        })().catch((error) => {
          adoptionError = error;
          throw error;
        });
        return adoption;
      });
      return pending.then((owner) => {
        assertAuthorCurrent();
        assertCandidateCurrent();
        owner.captureReadWitness().assertCurrent();
        return owner;
      });
    },
  };
  return Object.freeze(startup);
}

export function openAndBindGlobalMaterialOwnerForAuthor(
  startup: GlobalMaterialStartup,
  event: IpcMainInvokeEvent,
  native: GlobalMaterialAuthorNative,
  bind: (owner: GlobalMaterialOwnerRuntime) => void,
  assertAuthorScopeCurrent: () => void,
): Promise<() => void> {
  const assertAuthorCurrent = captureScopedAuthor(event, assertAuthorScopeCurrent);
  if (!startup.openOwnerForAuthor)
    throw new Error('global-material-author-initializer-unavailable');
  return bindAuthorOwner(
    startup.openOwnerForAuthor(event, native, assertAuthorScopeCurrent),
    event,
    bind,
    assertAuthorCurrent,
  );
}

export function initializeAndBindGlobalMaterialLibrary(
  startup: GlobalMaterialStartup,
  event: IpcMainInvokeEvent,
  snapshotKey: string,
  native: GlobalMaterialInitializationNative,
  bind: (owner: GlobalMaterialOwnerRuntime) => void,
  assertScopeCurrent: () => void,
  readers: GlobalMaterialLegacyReaders,
  mode: 'initialize' | 'recover' = 'initialize',
): Promise<void> {
  const assertCurrent = captureScopedAuthor(event, assertScopeCurrent);
  const pending =
    mode === 'recover'
      ? (startup.recoverGlobalLibrary?.(event, native, assertScopeCurrent, readers) ??
        Promise.reject(new Error('global-material-recovery-unavailable')))
      : (startup.initializeGlobalLibrary?.(
          event,
          snapshotKey,
          native,
          assertScopeCurrent,
          readers,
        ) ?? Promise.reject(new Error('global-material-legacy-not-initializable')));
  return bindAuthorOwner(pending, event, bind, assertCurrent).then((check) => check());
}

function bindAuthorOwner(
  opening: Promise<GlobalMaterialOwnerRuntime>,
  event: IpcMainInvokeEvent,
  bind: (owner: GlobalMaterialOwnerRuntime) => void,
  assertAuthorCurrent: () => void,
): Promise<() => void> {
  return opening.then(async (owner) => {
    const assertAuth = () => {
      assertAuthorCurrent();
      owner.captureAuthorizationForMainFrame(event).assertCurrent();
    };
    assertAuth();
    try {
      bind(owner);
    } catch (error) {
      return closeOwnerAfterValidationFailure(
        owner,
        error,
        'global material author binding and close failed',
      );
    }
    return assertAuth;
  });
}

/** Startup owns an acquired native owner until binding succeeds. */
export async function openAndBindGlobalMaterialOwner(
  startup: GlobalMaterialStartup,
  bind: (owner: GlobalMaterialOwnerRuntime) => void | Promise<void>,
): Promise<GlobalMaterialOwnerRuntime> {
  const owner = await startup.openOwner();
  try {
    await bind(owner);
    return owner;
  } catch (error) {
    return closeOwnerAfterValidationFailure(
      owner,
      error,
      'global material owner binding and close failed',
    );
  }
}
