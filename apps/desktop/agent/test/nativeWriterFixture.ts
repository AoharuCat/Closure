import { createWriterNode as createNode } from '../src/nodes/writer-node';
import { scriptedNativeLoop } from './scriptedNativeFixtures';
export * from '../src/nodes/writer-node';
export function createWriterNode(deps: Parameters<typeof createNode>[0]) {
  return createNode({
    ...deps,
    createNativeLoop: deps.createNativeLoop ?? scriptedNativeLoop(deps.generate, '.', deps.signal),
  });
}
