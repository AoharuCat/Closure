/** Display projections only. The fingerprint compares a summary; it grants no authority. */
export type GlobalMaterialLibraryStatus =
  // Ordinary operations are available, including a qualified inert candidate.
  // This projection does not imply adoption/binding or permit a read to perform it.
  | { state: 'ready' }
  | { state: 'initializable'; snapshotKey: string; materialCount: number }
  | { state: 'recovery-required'; message: string };

export type GlobalMaterialLibraryInitializationMode = 'initialize' | 'recover';

export type GlobalMaterialLibraryInitializationInput = {
  snapshotKey: string;
  mode?: GlobalMaterialLibraryInitializationMode;
};

export type GlobalMaterialLibraryInitializationResult =
  | { ok: true }
  | {
      ok: false;
      error: 'not-initializable' | 'stale-preview' | 'initialization-failed';
      message: string;
    };
