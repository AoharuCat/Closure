import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { parseFlatYaml, type ApiKeyEntry } from '@closure/shared-contracts';
import type { SavedCodexConnection } from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedLogin';
import type {
  CodexConfigPublication,
  CodexConfigPublisher,
  CodexPublicationSelection,
  CodexPublicationState,
} from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedPublication';
import { getKeysDir } from '@closure/shell-core/config/configPathsAndSecrets';
import { readModelConfig } from '@closure/shell-core/config/modelConfigReaders';

export type CodexConnectionChange = (
  publications: readonly CodexConfigPublication[],
  publish: CodexConfigPublisher,
) => Promise<void>;

let codexConnectionChange: CodexConnectionChange | undefined;

export function setCodexLoginConnectionChangeHandler(handler: CodexConnectionChange): void {
  codexConnectionChange = handler;
}

export function getCodexLoginConnectionChangeHandler(): CodexConnectionChange | undefined {
  return codexConnectionChange;
}

export function codexPublicationSelection(key: ApiKeyEntry): CodexPublicationSelection {
  return {
    protocol: key.protocol,
    ...(key.cliExecutable ? { executable: key.cliExecutable } : {}),
    ...(key.cliConfigRef ? { configRef: key.cliConfigRef } : {}),
  };
}

export function codexPublicationFile(providerId: string): string {
  const directory = path.resolve(getKeysDir());
  const resolved = realpathSync(directory);
  if (
    (process.platform === 'win32'
      ? resolved.toLowerCase() !== directory.toLowerCase()
      : resolved !== directory) ||
    lstatSync(directory).isSymbolicLink()
  )
    throw new Error('codex-login-publication-uncertain');
  const file = path.resolve(directory, `${providerId}.yaml`);
  if (path.dirname(file) !== directory) throw new Error('codex-login-invalid-operation');
  return file;
}

export function codexFileIdentity(file: string): CodexConfigPublication['originalFile'] {
  const value = lstatSync(file, { bigint: true });
  if (!value.isFile() || value.isSymbolicLink() || value.nlink !== 1n)
    throw new Error('codex-login-publication-uncertain');
  return {
    dev: String(value.dev),
    ino: String(value.ino),
    size: String(value.size),
    mtimeNs: String(value.mtimeNs),
  };
}

export function sameCodexFile(
  file: string,
  expected: CodexConfigPublication['originalFile'],
): boolean {
  return JSON.stringify(codexFileIdentity(file)) === JSON.stringify(expected);
}

export function codexDeletionWitness(proof: CodexConfigPublication): string {
  if (!/^[0-9a-f-]{36}$/.test(proof.nonce)) throw new Error('codex-login-invalid-operation');
  return path.join(
    path.dirname(codexPublicationFile(proof.providerId)),
    `.codex-retired-${proof.providerId}-${proof.nonce}`,
  );
}

export function inspectCodexConfigPublication(
  proof: CodexConfigPublication,
  signal?: AbortSignal,
): CodexPublicationState {
  signal?.throwIfAborted();
  try {
    const file = codexPublicationFile(proof.providerId);
    const key = readModelConfig().keys.find((entry) => entry.id === proof.providerId);
    if (key && proof.after !== null) {
      codexFileIdentity(file);
      const raw = parseFlatYaml(readFileSync(file, 'utf8'));
      if (
        raw.closureCodexPublication === proof.nonce &&
        JSON.stringify(codexPublicationSelection(key)) === JSON.stringify(proof.after)
      )
        return 'published';
    }
    if (!key && proof.after === null) {
      const witness = codexDeletionWitness(proof);
      if (existsSync(witness) && sameCodexFile(witness, proof.originalFile)) return 'published';
    }
    if (
      key &&
      JSON.stringify(codexPublicationSelection(key)) === JSON.stringify(proof.before) &&
      sameCodexFile(file, proof.originalFile)
    )
      return 'unpublished';
  } catch {
    /* No same-text or missing-row inference can stand in for a commit witness. */
  }
  return 'uncertain';
}

export function readSavedCodexLoginConnection(
  providerId: string,
  signal: AbortSignal,
): SavedCodexConnection {
  signal.throwIfAborted();
  const key = readModelConfig().keys.find((entry) => entry.id === providerId);
  if (!key) throw new Error('codex-login-provider-deleted');
  if (key.protocol !== 'codex-cli') throw new Error('codex-login-stale-selection');
  if (key.models.length > 0 && !key.models.some((model) => model.capability === 'image')) {
    throw new Error('codex-cli-retired-manual-reselect');
  }
  return {
    providerId,
    selectionRevision: JSON.stringify(key),
    ...(key.cliExecutable ? { executable: key.cliExecutable } : {}),
    ...(key.cliConfigRef ? { configRef: key.cliConfigRef } : {}),
  };
}

export function assertSavedCodexLoginConnection(
  snapshot: SavedCodexConnection,
  signal: AbortSignal,
): void {
  if (
    readSavedCodexLoginConnection(snapshot.providerId, signal).selectionRevision !==
    snapshot.selectionRevision
  ) {
    throw new Error('codex-login-stale-selection');
  }
}

let modelConfigWriter:
  | ((
      config: import('@closure/shared-contracts').ModelConfig,
      publications?: readonly CodexConfigPublication[],
      opts?: { activePreset?: string },
    ) => void)
  | undefined;

/** Registered by `modelConfigWriters.ts` to keep codexConfigPublication -> writers acyclic. */
export function registerCodexConfigWriter(
  writer: (
    config: import('@closure/shared-contracts').ModelConfig,
    publications?: readonly CodexConfigPublication[],
    opts?: { activePreset?: string },
  ) => void,
): void {
  modelConfigWriter = writer;
}

export function attachCodexLoginConfigRef(
  snapshot: SavedCodexConnection,
  configRef: string,
  signal: AbortSignal,
): void {
  assertSavedCodexLoginConnection(snapshot, signal);
  if (!/^codex-dedicated:v1:[A-Za-z0-9_-]{16,128}$/.test(configRef))
    throw new Error('codex-login-invalid-operation');
  if (!modelConfigWriter) throw new Error('codex-login-writer-unregistered');
  const config = readModelConfig();
  modelConfigWriter(
    {
      ...config,
      keys: config.keys.map((key) =>
        key.id === snapshot.providerId ? { ...key, cliConfigRef: configRef } : key,
      ),
    },
    [],
    { activePreset: config.activePreset },
  );
  if (
    readModelConfig().keys.find((key) => key.id === snapshot.providerId)?.cliConfigRef !== configRef
  ) {
    throw new Error('codex-login-write-unconfirmed');
  }
}
