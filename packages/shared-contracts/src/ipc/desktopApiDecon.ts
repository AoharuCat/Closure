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
import type {
  TranscribeMediaIpcInput,
  TranscribeMediaIpcResult,
} from '../contracts/depiction-drift-epistemic';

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
  transcribeMedia(input: TranscribeMediaIpcInput): Promise<TranscribeMediaIpcResult>;
}
