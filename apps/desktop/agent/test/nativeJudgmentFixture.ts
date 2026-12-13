import type { NativeDialoguePorts } from '@closure/shared-contracts';
import type { GenerateFn } from '../src/nodes/llm-node';

/** Unit scheduling/visibility seam; actual native authority is tested in the shell fixtures. */
export async function nativeJudgmentPorts(generate: GenerateFn): Promise<NativeDialoguePorts> {
  const { scriptedNativePorts } = await import('./scriptedNativeFixtures');
  const ports = scriptedNativePorts(generate);
  ports.supportsExternalModel = async (ref) => ref?.keyId === 'agy';
  ports.resolveExternalTurnMode = async (ref, hasTools) =>
    ref?.keyId === 'agy' ? (hasTools ? 'closure-tools' : 'text-only') : undefined;
  return ports;
}
