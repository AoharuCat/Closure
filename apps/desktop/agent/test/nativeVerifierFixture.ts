import { createResearchVerifier as createVerifier } from '../src/nodes/research-verifier';
import { scriptedNativeLoop } from './scriptedNativeFixtures';
export * from '../src/nodes/research-verifier';
export function createResearchVerifier(deps: Parameters<typeof createVerifier>[0]) {
  return createVerifier({
    ...deps,
    createNativeLoop:
      deps.createNativeLoop ?? scriptedNativeLoop(deps.generate, deps.projectPath, deps.signal),
  });
}
