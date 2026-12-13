import type { CliTurnQualification } from '@closure/shared-contracts';
import {
  probeAntigravityAcpCli,
  type AntigravityAcpCliCapabilities,
  type ProbeAntigravityAcpCliDeps,
} from './antigravityAcpBinaryContract';

export type AcpSourceQualification = Pick<
  CliTurnQualification,
  'toolIsolation' | 'executableVersion'
> & {
  readonly cliCapabilities?: AntigravityAcpCliCapabilities;
};

/**
 * Qualifies an installed `agy` binary via public CLI probing (`--version` + `acp --help`)
 * with `(canonicalPath, size, mtimeNs)` in-memory caching.
 *
 * Replaces all legacy Go `pclntab` binary decompilation, PE/ELF/Mach-O container
 * parsing, SHA-256 executable pinning, and `1.5.x` version whitelists.
 */
export async function qualifyInstalledAntigravityAcp(
  executable: string,
  signal?: AbortSignal,
  deps?: ProbeAntigravityAcpCliDeps,
): Promise<AcpSourceQualification> {
  signal?.throwIfAborted();
  const probed = await probeAntigravityAcpCli(executable, signal, deps);
  if (!probed) {
    return { toolIsolation: 'unverified' };
  }
  return {
    toolIsolation: 'verified',
    executableVersion: probed.version,
    cliCapabilities: probed,
  };
}
