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
import { requireCurrentMainFrame } from '../ipc/nativeMainFrame';
import { resolveRegistryStateRoot } from '../db/registryStateRoot';
import type {
  GlobalMaterialOwnerRuntime,
  GlobalMaterialRoots,
} from '../runtime/piDurable/globalMaterialOwner';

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
  >;

function captureAuthorFrame(event: IpcMainInvokeEvent): () => void {
  requireCurrentMainFrame(event);
  const sender = event.sender,
    frame = event.senderFrame;
  return () => {
    requireCurrentMainFrame(event);
    if (event.sender !== sender || event.senderFrame !== frame)
      throw new Error('native IPC: untrusted-frame');
  };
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
    if (!present(directory)) mkdirSync(directory, { mode: 0o700 });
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
  const within = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === '' ||
      (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))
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
      return {
        journal,
        namespace: witness(namespace, true),
        registry: witness(registryStateRoot, true),
        materials: witness(roots.materialsRoot, true),
        journalWitness: witness(journal, false),
      };
    } catch {
      return undefined;
    } // Existing-only opening still reports its original refusal.
  })();

  // Existing roots are retained for the separately authorized explicit new-identity action.
  const legacyRoots = (() => {
    try {
      return {
        namespace: witness(namespace, true),
        registry: witness(registryStateRoot, true),
        materials: witness(roots.materialsRoot, true),
      };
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
    let created = false;
    try {
      mkdirSync(namespace, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    if (created) {
      const namespaceWitness = witness(namespace, true);
      assertSeparate(namespace, userDataRoot);
      // Reserve before enrollment, retaining uncertainty even if a later mkdir,
      // registry initialization or native factory operation fails.
      const hintWitness = persistExpectation(userDataRoot, hint, namespace);
      noLinks(registryStateRoot);
      assertWitness(namespace, true, namespaceWitness);
      // Ordinary registry initialization in another process can create a child
      // under our actual new namespace. That is not a second namespace creator.
      try {
        mkdirSync(registryStateRoot, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const registryWitness = witness(registryStateRoot, true);
      noLinks(roots.materialsRoot);
      assertWitness(namespace, true, namespaceWitness);
      try {
        mkdirSync(roots.materialsRoot, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const materialsWitness = witness(roots.materialsRoot, true);
      const userDataWitness = witness(userDataRoot, true);
      assertCreationCurrent = () => {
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
  let adoptionExpectation: { hint: string } | undefined;
  let adoptedOwner: GlobalMaterialOwnerRuntime | undefined;
  let availableOwner: GlobalMaterialOwnerRuntime | undefined;
  let openingError: unknown;
  let adoptionError: unknown;
  let assertAdoptedOwnerCurrent: (() => void) | undefined;
  let legacyInitialization: { snapshotKey: string; assertCurrent(): void } | undefined;
  let existingBindingMissing = false;
  const assertCandidateCurrent = () => {
    if (existingCandidate === undefined || initiallyExpected || assertCreationCurrent !== undefined)
      throw new Error('global-material-existing-adoption-unavailable');
    assertOrdinaryRegistry(registryStateRoot, resolveRegistryStateRoot());
    assertSeparate(namespace, userDataRoot);
    assertWitness(namespace, true, existingCandidate.namespace);
    assertWitness(registryStateRoot, true, existingCandidate.registry);
    assertWitness(roots.materialsRoot, true, existingCandidate.materials);
    assertWitness(existingCandidate.journal, false, existingCandidate.journalWitness);
    assertAdoptionUserDataCurrent?.();
    if (adoptionExpectation === undefined) {
      if (present(hint)) throw new Error('global-material-existing-adoption-recovery-required');
    } else {
      assertWitness(hint, false, adoptionExpectation.hint);
    }
  };
  const assertLegacyRootsCurrent = () => {
    if (legacyRoots === undefined || assertCreationCurrent !== undefined)
      throw new Error('global-material-legacy-not-initializable');
    assertOrdinaryRegistry(registryStateRoot, resolveRegistryStateRoot());
    assertSeparate(namespace, userDataRoot);
    assertWitness(namespace, true, legacyRoots.namespace);
    assertWitness(registryStateRoot, true, legacyRoots.registry);
    assertWitness(roots.materialsRoot, true, legacyRoots.materials);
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
      if (adoptedOwner !== undefined) {
        try {
          assertAdoptedOwnerCurrent!();
          adoptedOwner.captureReadWitness().assertCurrent();
          return { state: 'ready' };
        } catch (error) {
          return {
            state: 'recovery-required',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
      if (availableOwner !== undefined) {
        try {
          availableOwner.captureReadWitness().assertCurrent();
          return { state: 'ready' };
        } catch (error) {
          return {
            state: 'recovery-required',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
      if (adoption !== undefined)
        return {
          state: 'recovery-required',
          message:
            adoptionError instanceof Error
              ? adoptionError.message
              : 'global-material-owner-unavailable',
        };
      try {
        native.readGlobalMaterialOwnerBinding();
        return {
          state: 'recovery-required',
          message:
            openingError instanceof Error
              ? openingError.message
              : 'global-material-owner-unavailable',
        };
      } catch {
        /* A qualified inert candidate is ready for later ordinary author adoption. */
      }
      if (existingCandidate !== undefined) {
        if (opening !== undefined && !existingBindingMissing)
          return {
            state: 'recovery-required',
            message:
              openingError instanceof Error
                ? openingError.message
                : 'global-material-owner-unavailable',
          };
        try {
          assertCandidateCurrent();
          native.captureGlobalMaterialLegacyAdoptionQualification(event, { roots }).assertCurrent();
          return { state: 'ready' };
        } catch (error) {
          return {
            state: 'recovery-required',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }
      return readers.globalMaterialLegacyStatus(() => {
        assertLegacyAbsent(readers);
        return readLegacy(readers);
      });
    },
    initializeGlobalLibrary(event, snapshotKey, native, assertScopeCurrent, readers) {
      // Explicit IPC intent is captured synchronously; snapshotKey only compares displayed state.
      const assertFrameCurrent = captureAuthorFrame(event);
      const assertAuthorCurrent = () => {
        assertFrameCurrent();
        assertScopeCurrent();
      };
      assertAuthorCurrent();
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
          try {
            await owner.closeForMaintenance();
          } catch (cleanup) {
            throw new AggregateError(
              [error, cleanup],
              'global material initialization validation and close failed',
              { cause: cleanup },
            );
          }
          throw error;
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
          try {
            assertInitialBindingCurrent();
            return owner;
          } catch (error) {
            try {
              await owner.closeForMaintenance();
            } catch (closeError) {
              throw new AggregateError(
                [error, closeError],
                'global material enrollment validation and close failed',
                { cause: closeError },
              );
            }
            throw error;
          }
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
        try {
          assertOrdinaryRegistry(registryStateRoot, resolveRegistryStateRoot());
          assertSeparate(namespace, userDataRoot);
          assertWitness(registryStateRoot, true, registryWitness);
          assertWitness(userDataRoot, true, userDataWitness);
          assertWitness(hint, false, expected);
          return owner;
        } catch (error) {
          try {
            await owner.closeForMaintenance();
          } catch (closeError) {
            throw new AggregateError(
              [error, closeError],
              'global material startup validation and close failed',
              { cause: closeError },
            );
          }
          throw error;
        }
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
      // Every caller captures synchronously, including callers joining a pending
      // open. No cached Promise can stand in for that caller's frame/root proof.
      const assertFrameCurrent = captureAuthorFrame(event);
      const assertAuthorCurrent = () => {
        assertFrameCurrent();
        assertAuthorScopeCurrent();
      };
      assertAuthorCurrent();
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
          try {
            assertInitialBindingCurrent();
            adoptedOwner = owner;
            assertAdoptedOwnerCurrent = assertCandidateCurrent;
            opening = Promise.resolve(owner);
            return owner;
          } catch (error) {
            try {
              await owner.closeForMaintenance();
            } catch (closeError) {
              throw new AggregateError(
                [error, closeError],
                'global material adoption validation and close failed',
                { cause: closeError },
              );
            }
            throw error;
          }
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

/** Ordinary author mutation only; binding issues no parser/model authority. */
export function openAndBindGlobalMaterialOwnerForAuthor(
  startup: GlobalMaterialStartup,
  event: IpcMainInvokeEvent,
  native: GlobalMaterialAuthorNative,
  bind: (owner: GlobalMaterialOwnerRuntime) => void,
  assertAuthorScopeCurrent: () => void,
): Promise<() => void> {
  const assertFrameCurrent = captureAuthorFrame(event);
  const assertAuthorCurrent = () => {
    assertFrameCurrent();
    assertAuthorScopeCurrent();
  };
  assertAuthorCurrent();
  if (startup.openOwnerForAuthor === undefined)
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
): Promise<void> {
  const assertFrameCurrent = captureAuthorFrame(event);
  const assertCurrent = () => {
    assertFrameCurrent();
    assertScopeCurrent();
  };
  assertCurrent();
  if (startup.initializeGlobalLibrary === undefined)
    throw new Error('global-material-legacy-not-initializable');
  return bindAuthorOwner(
    startup.initializeGlobalLibrary(event, snapshotKey, native, assertScopeCurrent, readers),
    event,
    bind,
    assertCurrent,
  ).then((assertBoundCurrent) => {
    assertBoundCurrent();
  });
}

function bindAuthorOwner(
  opening: Promise<GlobalMaterialOwnerRuntime>,
  event: IpcMainInvokeEvent,
  bind: (owner: GlobalMaterialOwnerRuntime) => void,
  assertAuthorCurrent: () => void,
): Promise<() => void> {
  return opening.then(async (owner) => {
    assertAuthorCurrent();
    owner.captureAuthorizationForMainFrame(event).assertCurrent();
    try {
      bind(owner);
    } catch (error) {
      try {
        await owner.closeForMaintenance();
      } catch (closeError) {
        throw new AggregateError(
          [error, closeError],
          'global material author binding and close failed',
          { cause: closeError },
        );
      }
      throw error;
    }
    return () => {
      assertAuthorCurrent();
      owner.captureAuthorizationForMainFrame(event).assertCurrent();
    };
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
    try {
      await owner.closeForMaintenance();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        'global material owner binding and close failed',
        { cause: closeError },
      );
    }
    throw error;
  }
}
