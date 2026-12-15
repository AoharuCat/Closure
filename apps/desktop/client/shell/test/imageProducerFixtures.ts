import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTestSharpEsmEntry } from './helpers/syntheticSharpResources';

const fixtures = fileURLToPath(new URL('./fixtures/image-producer/', import.meta.url));
const native = JSON.parse(readFileSync(path.join(fixtures, 'native.json'), 'utf8')) as {
  nativeEntryRelativeToWorkspace: string;
  nativeEntrySha256: string;
  fixtureSha256: string;
};
const temporary = fileURLToPath(new URL('../../../../../.t/', import.meta.url));
let ownedRoot: string | undefined;
export function imageTestRoot(): string {
  if (process.env.IMAGE_PRODUCER_TEST_ROOT) return process.env.IMAGE_PRODUCER_TEST_ROOT;
  mkdirSync(temporary, { recursive: true });
  return (ownedRoot ??= realpathSync.native(mkdtempSync(path.join(temporary, 'image-'))));
}
export function imageTestInput(): string {
  if (process.env.IMAGE_PRODUCER_TEST_INPUT) return process.env.IMAGE_PRODUCER_TEST_INPUT;
  const bytes = Buffer.from(
    readFileSync(path.join(fixtures, 'TEST-image.png.base64'), 'utf8').trim(),
    'base64',
  );
  if (createHash('sha256').update(bytes).digest('hex') !== native.fixtureSha256)
    throw new Error('TEST image fixture changed');
  const filename = path.join(imageTestRoot(), 'TEST-image.png');
  if (!existsSync(filename)) writeFileSync(filename, bytes);
  return filename;
}
export function imageTestSharpEntry(): string {
  if (process.env.IMAGE_PRODUCER_SHARP_ENTRY) return process.env.IMAGE_PRODUCER_SHARP_ENTRY;
  // The retained native control declares one admitted resource closure. Never resolve a
  // different global Sharp or silently replace actual decoding with a fixture decoder.
  for (let parent = path.resolve(fixtures); ; ) {
    const entry = path.join(parent, native.nativeEntryRelativeToWorkspace);
    if (existsSync(entry)) {
      if (
        createHash('sha256').update(readFileSync(entry)).digest('hex') !== native.nativeEntrySha256
      )
        throw new Error('TEST native Sharp entry changed');
      return entry;
    }
    const next = path.dirname(parent);
    if (next === parent) {
      let dir = path.resolve(fixtures);
      let workspaceSharp: string | undefined;
      for (;;) {
        const direct = path.join(dir, 'node_modules', 'sharp', 'package.json');
        if (existsSync(direct)) {
          workspaceSharp = realpathSync.native(path.dirname(direct));
          break;
        }
        const pnpmDir = path.join(dir, 'node_modules', '.pnpm');
        if (existsSync(pnpmDir)) {
          const match = readdirSync(pnpmDir).find((item) => item.startsWith('sharp@'));
          if (match) {
            const candidate = path.join(pnpmDir, match, 'node_modules', 'sharp');
            if (existsSync(path.join(candidate, 'package.json'))) {
              workspaceSharp = realpathSync.native(candidate);
              break;
            }
          }
        }
        const up = path.dirname(dir);
        if (up === dir) break;
        dir = up;
      }
      if (!workspaceSharp) return resolveTestSharpEsmEntry();
      const shimDir = path.join(imageTestRoot(), 'sharp-shim');
      mkdirSync(shimDir, { recursive: true });
      const shimEntry = path.join(shimDir, 'index.mjs');
      writeFileSync(
        shimEntry,
        `import { createRequire } from 'node:module';
const actual = createRequire(import.meta.url)(${JSON.stringify(workspaceSharp)});
function wrapped(input, options) {
  const pipeline = actual(input, options);
  if (typeof pipeline.autoOrient !== 'function') pipeline.autoOrient = function autoOrient() { return this.rotate(); };
  return pipeline;
}
Object.setPrototypeOf(wrapped, actual);
for (const key of Object.keys(actual)) wrapped[key] = actual[key];
export default wrapped;
`,
      );
      return shimEntry;
    }
    parent = next;
  }
}
export function closeImageTestRoot(): void {
  if (ownedRoot && path.dirname(ownedRoot) === path.resolve(temporary))
    rmSync(ownedRoot, { recursive: true, force: true });
  ownedRoot = undefined;
}
