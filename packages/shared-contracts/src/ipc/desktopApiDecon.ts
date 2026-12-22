import type {
  DeconExportLocalInput,
  DeconExportLocalResult,
  DeconMutateEntityOverrideInput,
  DeconMutateEntityOverrideResult,
  DeconQuerySliceInput,
  DeconQuerySliceResult,
  MaterialPromoteToGlobalInput,
  MaterialPromoteToGlobalResult,
} from '../contracts/deconQueryAndOverrideSchemas';

export interface DeconQueryAndOverrideDesktopApi {
  deconQuerySlice(input: DeconQuerySliceInput): Promise<DeconQuerySliceResult>;
  deconMutateEntityOverride(
    input: DeconMutateEntityOverrideInput,
  ): Promise<DeconMutateEntityOverrideResult>;
  deconExportLocal(input: DeconExportLocalInput): Promise<DeconExportLocalResult>;
}

export interface MaterialsPromoteDesktopApi {
  promoteMaterialToGlobal(
    input: MaterialPromoteToGlobalInput,
  ): Promise<MaterialPromoteToGlobalResult>;
}
