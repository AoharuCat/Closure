import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { statFile, uncache } from '@electron/asar';
import type { ClaudeSdk } from './sdkSession';
import { abortable, abortError } from './process';
import { probeClaudeCompatibility } from './compatibilityProbe';

export interface ClaudeCompatibility {
  /** Memory-only cache identity. Contains hashes of executable code, never credentials. */
  readonly identity: string;
  readonly artifacts: readonly string[];
  assertCurrent(signal: AbortSignal): Promise<void>;
}
interface Artifact {
  path: string;
  stamp: string;
  hash: string;
}
const qualified = new Set<string>();
const qualifying = new Map<string, Promise<void>>();
const loadedSdk = new WeakMap<ClaudeSdk, string>();
const verifiedAsarContainerStamp = new Map<string, string>();
const verifiedAsarEntryMetadata = new Map<
  string,
  { readonly size: number; readonly unpacked?: boolean }
>();
function fileStamp(file: string, info: Stats): string {
  return [file, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs, info.birthtimeMs].join(
    '|',
  );
}
async function ordinaryAsarFileSystem(file: string): Promise<typeof import('node:fs') | undefined> {
  if (!process.versions.electron) return undefined;
  const physical = createRequire(file)('original-fs') as typeof import('node:fs');
  const normalized = path.normalize(file);
  const root = path.parse(normalized).root;
  let ancestor = root;
  let ordinary = false;
  for (const part of normalized.slice(root.length).split(path.sep).slice(0, -1)) {
    ancestor = path.join(ancestor, part);
    if (!part.toLowerCase().endsWith('.asar')) continue;
    // Select physical entry I/O only after proving every ASAR-looking ancestor
    // is an actual directory. Real archives retain their virtual entry reader.
    if (!(await physical.promises.lstat(ancestor)).isDirectory()) return undefined;
    ordinary = true;
  }
  return ordinary ? physical : undefined;
}
async function stamp(file: string): Promise<string> {
  const ordinary = await ordinaryAsarFileSystem(file);
  if (ordinary) {
    const info = await ordinary.promises.lstat(file);
    if (!info.isFile()) throw new Error('claude-cli-compatibility-artifact-invalid');
    return fileStamp(await ordinary.promises.realpath(file), info);
  }
  const info = await lstat(file);
  if (!info.isFile()) throw new Error('claude-cli-compatibility-artifact-invalid');
  const canonical = await realpath(file);
  const root = path.parse(canonical).root;
  const parts = canonical.slice(root.length).split(path.sep);
  let ancestor = root;
  for (const part of parts.slice(0, -1)) {
    ancestor = path.join(ancestor, part);
    if (!part.toLowerCase().endsWith('.asar')) continue;
    // ASAR's root is virtual too. Read only the physical container/backing via
    // Electron's public original-fs builtin, without changing global ASAR mode.
    const physical: Pick<typeof import('node:fs/promises'), 'lstat' | 'realpath'> = process.versions
      .electron
      ? (createRequire(canonical)('original-fs') as typeof import('node:fs')).promises
      : { lstat, realpath };
    const container = await physical.lstat(ancestor);
    if (!container.isFile()) continue; // A directory named *.asar is still an ordinary filesystem source.
    const entry = path.relative(ancestor, canonical);
    // Cache parsed ASAR header & entry metadata by physical container `(mtimeMs, size)`
    // so repeated discovery checks never re-parse `app.asar` synchronously unless the archive changes.
    const containerKey = `${container.mtimeMs}:${container.size}`;
    if (verifiedAsarContainerStamp.get(ancestor) !== containerKey) {
      uncache(ancestor);
      verifiedAsarContainerStamp.set(ancestor, containerKey);
      const entryPrefix = `${ancestor}\u0000`;
      for (const k of verifiedAsarEntryMetadata.keys()) {
        if (k.startsWith(entryPrefix)) verifiedAsarEntryMetadata.delete(k);
      }
    }
    const metaKey = `${ancestor}\u0000${entry}`;
    let metadata = verifiedAsarEntryMetadata.get(metaKey);
    if (!metadata) {
      const rawMeta = statFile(ancestor, entry, false);
      if (
        !('size' in rawMeta) ||
        (rawMeta.unpacked !== undefined && typeof rawMeta.unpacked !== 'boolean')
      )
        throw new Error('claude-cli-compatibility-artifact-invalid');
      metadata = { size: rawMeta.size, unpacked: rawMeta.unpacked };
      verifiedAsarEntryMetadata.set(metaKey, metadata);
    }
    if (metadata.size !== info.size) throw new Error('claude-cli-compatibility-artifact-invalid');
    let unpackedStamp: string | undefined;
    if (metadata.unpacked) {
      const unpacked = path.join(ancestor + '.unpacked', entry);
      const backing = await physical.lstat(unpacked);
      if (!backing.isFile()) throw new Error('claude-cli-compatibility-artifact-invalid');
      unpackedStamp = fileStamp(await physical.realpath(unpacked), backing);
    }
    // Electron assigns a new synthetic inode on each virtual entry stat. Bind
    // the real archive/backing identities; artifact() still hashes the full entry.
    return JSON.stringify([
      'asar',
      fileStamp(await physical.realpath(ancestor), container),
      entry,
      info.size,
      info.mode,
      unpackedStamp,
    ]);
  }
  return fileStamp(canonical, info);
}
async function artifact(file: string, signal: AbortSignal): Promise<Artifact> {
  const before = await stamp(file);
  const hash = createHash('sha256');
  const ordinary = await ordinaryAsarFileSystem(file);
  const stream = (ordinary?.createReadStream ?? createReadStream)(file, { signal });
  for await (const part of stream) hash.update(part);
  if (before !== (await stamp(file))) throw new Error('claude-cli-compatibility-source-changed');
  return { path: file, stamp: before, hash: hash.digest('hex') };
}
/** Qualify actual installed code, irrespective of its version label. No user profile is accepted. */
export async function qualifyClaudeCompatibility(
  executable: string,
  sdk: ClaudeSdk,
  signal: AbortSignal,
): Promise<ClaudeCompatibility> {
  if (signal.aborted) throw signal.reason ?? abortError();
  if (
    typeof sdk.query !== 'function' ||
    typeof sdk.resolveSettings !== 'function' ||
    typeof sdk.createSdkMcpServer !== 'function' ||
    typeof sdk.closureSdkArtifacts !== 'function' ||
    !sdk.CallToolRequestSchema ||
    !sdk.ListToolsRequestSchema
  )
    throw new Error('claude-cli-compatibility-sdk-contract');
  let captured: Artifact[];
  try {
    const files = [...new Set([executable, ...sdk.closureSdkArtifacts()])];
    if (
      files.length < 3 ||
      files.length > 16 ||
      files.some((file) => typeof file !== 'string' || !path.isAbsolute(file))
    )
      throw new Error('claude-cli-compatibility-sdk-contract');
    captured = await abortable(Promise.all(files.map((file) => artifact(file, signal))), signal);
  } catch (error) {
    if (signal.aborted) throw signal.reason ?? abortError();
    if (error instanceof Error && /^claude-cli-compatibility-/.test(error.message)) throw error;
    throw new Error('claude-cli-compatibility-artifact-unavailable');
  }
  const sdkIdentity = JSON.stringify(captured.slice(1));
  const loaded = loadedSdk.get(sdk);
  if (loaded && loaded !== sdkIdentity)
    throw new Error('claude-cli-compatibility-sdk-restart-required');
  loadedSdk.set(sdk, sdkIdentity);
  const identity = createHash('sha256')
    .update('closure-claude-contract-v1')
    .update(JSON.stringify(captured))
    .digest('hex');
  const assertCurrent = async (currentSignal: AbortSignal): Promise<void> => {
    if (currentSignal.aborted) throw currentSignal.reason ?? abortError();
    try {
      await abortable(
        Promise.all(
          captured.map(async (file) => {
            if ((await stamp(file.path)) !== file.stamp)
              throw new Error('claude-cli-compatibility-source-changed');
          }),
        ),
        currentSignal,
      );
    } catch (error) {
      if (currentSignal.aborted) throw currentSignal.reason ?? abortError();
      throw new Error('claude-cli-compatibility-source-changed', { cause: error });
    }
    if (currentSignal.aborted) throw currentSignal.reason ?? abortError();
  };
  if (!qualified.has(identity)) {
    let pending = qualifying.get(identity);
    if (!pending) {
      pending = (async () => {
        await probeClaudeCompatibility(executable, sdk, signal);
        await assertCurrent(signal);
        // Bound process-local successes; failed/cancelled or changed sources never enter the cache.
        if (qualified.size >= 16) qualified.delete(qualified.values().next().value!);
        qualified.add(identity);
      })();
      qualifying.set(identity, pending);
      void pending
        .finally(() => {
          if (qualifying.get(identity) === pending) qualifying.delete(identity);
        })
        .catch(() => undefined);
    }
    await abortable(pending, signal);
  }
  await assertCurrent(signal);
  return {
    identity,
    artifacts: Object.freeze(captured.slice(1).map((file) => file.path)),
    assertCurrent,
  };
}
