import { registerDbRuntimePorts } from '@closure/shell-core/core/dbRuntimePorts';
import * as materialIngestMod from '../../main/ipc/toolHandlers/materialIngest';
import * as parseDocMod from '../../main/ipc/toolHandlers/parseDocumentHandlers';
import * as globalMatLocalMod from '../../main/runtime/piDurable/globalMaterialLocalOutcome';
import * as globalMatPubMod from '../../main/runtime/piDurable/globalMaterialPublication';

/**
 * Registers real `dbRuntimePorts` providers for isolated `db/materialIndexer` tests.
 */
export function registerMaterialDbRuntimePortsForTest(): void {
  registerDbRuntimePorts({
    materialIngest: {
      ingestMaterial: materialIngestMod.ingestMaterial as (...args: unknown[]) => Promise<unknown>,
      createMaterialNativeOperation: materialIngestMod.createMaterialNativeOperation as (
        ...args: unknown[]
      ) => unknown,
    },
    localMaterialParser: {
      parseLocalMaterialToMarkdown: parseDocMod.parseLocalMaterialToMarkdown as (
        ...args: unknown[]
      ) => Promise<unknown>,
    },
    globalMaterialLocalOutcome: {
      assertLocalFailureSource: globalMatLocalMod.assertLocalFailureSource as (
        ...args: unknown[]
      ) => unknown,
      isKnownLocalFailureReason: globalMatLocalMod.isKnownLocalFailureReason as (
        reason: unknown,
      ) => boolean,
      localFailureProjection: globalMatLocalMod.localFailureProjection as (
        ...args: unknown[]
      ) => unknown,
      observeLocalMaterialSource: globalMatLocalMod.observeLocalMaterialSource as (
        ...args: unknown[]
      ) => unknown,
    },
    globalMaterialPublication: {
      readGlobalMaterialPublication: globalMatPubMod.readGlobalMaterialPublication as (
        ...args: unknown[]
      ) => unknown,
      publicationRowIsAfter: globalMatPubMod.publicationRowIsAfter as (
        original: unknown,
        json: string | null,
      ) => boolean,
      materialMaintenanceKey: globalMatPubMod.materialMaintenanceKey as (
        material: unknown,
      ) => string,
      materialMaintenanceRowKey: globalMatPubMod.materialMaintenanceRowKey as (
        json: string | null,
      ) => string | undefined,
      materialMaintenanceMatches: globalMatPubMod.materialMaintenanceMatches as (
        material: unknown,
        json: string | null,
      ) => boolean,
      materialProjectionMatches: globalMatPubMod.materialProjectionMatches as (
        material: unknown,
        json: string | null,
      ) => boolean,
    },
  });
}
