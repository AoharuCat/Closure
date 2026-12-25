import { assertSafePath, assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { assertProjectRestoreAdmissionOpen } from '@closure/storage-engine/fs/projectWriteLock';
import { resolveProjectWorkIdentity } from '../../../../fs/sourceObserver';
import type { ImageOperationCaller } from '../../../../imageStudio/imageOperation';
import type { DocumentParseOriginal } from '@closure/media-research/research/documentParseJob';
import {
  type DocumentParseIndexRead,
  type DocumentParseIndexResources,
  getDocumentParseIndexResources as getRegisteredDocumentParseIndexResources,
  withDocumentParseNativeOwnerOpening,
} from '../../../../research/documentParseService';
import { verifyOrRenewDocumentOwnerLease } from '@closure/pi-runtime-host/runtime/piDurable/dialogueHost/ownerLeaseCheck';
import type { ProjectHostState } from '../types/internalHostState';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { join } from 'node:path';
import type { HostKernel } from '../kernel/kernelSessionMappings';

export function createDocParserAndImageAuth(kernel: HostKernel) {
  const { actor, assertProject, ensureHost, mutable, now, options, projectPath } = kernel;
  const documentWorkIdentity = () => {
    const selected = options.resolveWorkIdentity?.();
    if (selected) return Object.freeze({ ...selected });
    const resolved = resolveProjectWorkIdentity(projectPath);
    if (!resolved.ok) throw new Error('native-document-work-unavailable');
    return Object.freeze({ ...resolved.identity });
  };
  const assertDocumentOwnerCurrent = (
    host: ProjectHostState,
    identity: ReturnType<typeof documentWorkIdentity>,
    renewLease = false,
  ) => {
    if (mutable.state !== host || host.closed) throw new Error('native-document-owner-unavailable');
    assertSafePath(projectPath);
    const current = documentWorkIdentity();
    if (current.workId !== identity.workId || current.registryId !== identity.registryId)
      throw new Error('native-document-work-changed');
    verifyOrRenewDocumentOwnerLease(
      projectPath,
      host.runtime.owner,
      host.runtime.adapter,
      now,
      renewLease,
    );
  };
  const qualifyImageCaller = (caller: ImageOperationCaller) => {
    assertProject(caller.capture.projectPath);
    caller.capture.assertCurrent();
    caller.studio.assertCurrent();
    const identity = documentWorkIdentity();
    if (
      caller.studio.novelId !== identity.workId ||
      caller.studio.registryId !== identity.registryId
    ) {
      throw new Error('image-operation-caller-project-mismatch');
    }
    return identity;
  };
  const qualifyImageOwner = (held: ProjectHostState, caller: ImageOperationCaller) => {
    const identity = qualifyImageCaller(caller);
    const assertHeld = () => {
      if (mutable.closing || mutable.restoreOwner) throw new Error('native-project-host-closed');
      assertProjectRestoreAdmissionOpen(projectPath);
      assertDocumentOwnerCurrent(held, identity);
    };
    assertHeld();
    return { identity, assertHeld };
  };

  const assertDocumentIntakeOpen = () => {
    if (mutable.documentParserIntakeClosed || mutable.closing || mutable.restoreOwner)
      throw new Error('native-document-intake-closed');
    assertProjectRestoreAdmissionOpen(projectPath);
  };
  const registerDocumentParser = (assertAdmission?: () => void): Promise<void> => {
    if (mutable.documentParserIntakeClosed || mutable.closing || mutable.restoreOwner)
      return Promise.reject(new Error('native-document-intake-closed'));
    if (mutable.documentParserOpening) return mutable.documentParserOpening;
    try {
      assertDocumentIntakeOpen();
      mutable.documentParserOpening = withDocumentParseNativeOwnerOpening(() =>
        (async () => {
          const host = await ensureHost(),
            identity = documentWorkIdentity();
          const artifactRoot = join(
            projectPath,
            WORKSPACE_DIRECTORY_NAME,
            'runtime',
            'parser-artifacts',
          );
          const assertCurrent = () => {
            assertDocumentOwnerCurrent(host, identity);
            assertWithinProject(projectPath, artifactRoot);
          };
          assertAdmission?.();
          assertDocumentIntakeOpen();
          assertWithinProject(projectPath, artifactRoot);
          if (assertAdmission) assertDocumentOwnerCurrent(host, identity, true);
          assertDocumentIntakeOpen();
          assertCurrent();
          if (mutable.documentParserRegistration) {
            mutable.documentParserAssertCurrent!();
            return;
          }
          const service = await import('../../../../research/documentParseService');
          assertAdmission?.();
          assertDocumentIntakeOpen();
          assertCurrent();
          mutable.documentParserRegistration = service.registerDocumentParseNativeOwner({
            runtime: host.runtime,
            namespace: {
              kind: 'project',
              projectPath,
              workId: identity.workId,
              registryId: identity.registryId,
            },
            artifactRoot,
            assertCurrent,
          });
          mutable.documentParserAssertCurrent = assertCurrent;
          mutable.documentParserReadAdmission = () => {
            assertWithinProject(projectPath, artifactRoot);
            assertDocumentOwnerCurrent(host, identity, true);
            assertCurrent();
            return assertCurrent;
          };
        })().finally(() => {
          mutable.documentParserOpening = undefined;
        }),
      );
      return mutable.documentParserOpening;
    } catch (error) {
      return Promise.reject(error);
    }
  };
  const drainDocumentParser = async () => {
    mutable.documentParserIntakeClosed = true;
    // A late import must recheck intake. Its original caller still receives any
    // registration refusal; it cannot install after this drain has captured it.
    if (mutable.documentParserOpening) await Promise.allSettled([mutable.documentParserOpening]);
    mutable.documentParserRegistration?.sealIntake();
    mutable.documentParserRegistration?.stopWaiting();
    await mutable.documentParserRegistration?.drain();
  };
  const admitDocumentParserStateRead = (assertAdmission: () => void): (() => void) | undefined => {
    assertAdmission();
    assertDocumentIntakeOpen();
    const assertCurrent = mutable.documentParserReadAdmission?.();
    assertAdmission();
    assertDocumentIntakeOpen();
    return assertCurrent;
  };
  const getDocumentParseIndexResources = (
    namespace: DocumentParseOriginal['namespace'],
  ): DocumentParseIndexResources => {
    assertDocumentIntakeOpen();
    if (namespace.kind !== 'project') throw new Error('native-document-project-owner-required');
    assertProject(namespace.projectPath);
    const registration = mutable.documentParserRegistration;
    if (!registration) throw new Error('native-document-owner-unavailable');
    mutable.documentParserAssertCurrent!();
    const resources = getRegisteredDocumentParseIndexResources(namespace);
    if (
      resources.documentParseIndexRead !== registration.documentParseIndexRead ||
      resources.indexDocumentParseArtifact !== registration.indexDocumentParseArtifact
    )
      throw new Error('native-document-owner-changed');
    return resources;
  };
  const documentParseIndexRead: DocumentParseIndexRead = async (locator) => {
    assertDocumentIntakeOpen();
    const registration = mutable.documentParserRegistration;
    if (!registration) throw new Error('native-document-owner-unavailable');
    mutable.documentParserAssertCurrent!();
    // The same Task10 registration owns this read flight and its drain. Accepted
    // reads retain that owner's currentness during close, rather than consulting
    // the new-intake flag again after their await.
    return registration.documentParseIndexRead(locator);
  };
  return {
    documentWorkIdentity,
    assertDocumentOwnerCurrent,
    qualifyImageCaller,
    qualifyImageOwner,
    assertDocumentIntakeOpen,
    registerDocumentParser,
    drainDocumentParser,
    admitDocumentParserStateRead,
    getDocumentParseIndexResources,
    documentParseIndexRead,
  };
}
