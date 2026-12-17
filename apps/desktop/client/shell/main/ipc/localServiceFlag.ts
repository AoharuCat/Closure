import { LOCAL_MODEL_PROTOCOLS, type ModelProtocol } from '@closure/shared-contracts';

/** Key-file reader: only HTTP-compatible protocols may carry the non-sensitive local-service mark. */
export function readStoredLocalService(
  protocol: ModelProtocol,
  raw: Record<string, unknown>,
): boolean {
  return (
    LOCAL_MODEL_PROTOCOLS.has(protocol) &&
    (raw.localService === true || raw.localService === 'true')
  );
}
