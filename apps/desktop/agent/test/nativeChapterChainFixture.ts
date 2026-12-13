import { createChapterChainNodes as createNodes } from '../src/nodes/chapter-chain';
import { scriptedNativeLoop } from './scriptedNativeFixtures';
export * from '../src/nodes/chapter-chain';
export function createChapterChainNodes(...args: Parameters<typeof createNodes>) {
  args[8] ??= scriptedNativeLoop(args[0], args[2]?.projectPath, args[3]);
  return createNodes(...args);
}
