import { constants, realpathSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';
import {
  cliObservedBudgetSchema,
  type CliObservedBudget,
  type GenerationUsage,
  type ResolvedModel,
} from '@closure/shared-contracts';
import {
  CodexCliError,
  codexAccountPresent,
  readCodexCatalog,
  record,
  string,
} from '@closure/model-protocols/codex-cli';
import {
  AGY_IMAGE_UNSUPPORTED,
  qualifyCodexImageProtocol,
  runCodexImageOperation,
  type CliImageBytes,
  type CliImageOperationResult,
  type NativeCliImageIdentity,
} from '@closure/model-protocols/codex-cli/image-operation';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';
import { CODEX_ISOLATION_OVERRIDES, createCodexProfile, openCodexProfile } from '@closure/pi-runtime-host/runtime/cliBridge/codex/profile';
import { codexVersion, resolveCodexCommand } from '@closure/pi-runtime-host/runtime/cliBridge/codex/process';
import type { CodexManagedAuthService } from '@closure/pi-runtime-host/runtime/cliBridge/codex/managedAuth';
import type { CodexDedicatedAuthResolver } from '@closure/pi-runtime-host/runtime/cliBridge/codex/dedicatedSource';
import {
  getDesktopCodexDedicatedLogin,
  getDesktopCodexManagedAuth,
} from '../codexManagedAuthDesktop';

export interface CodexImageActionInput {
  readonly target: ResolvedModel;
  readonly identity: NativeCliImageIdentity;
  readonly prompt: string;
  readonly requestedCount: 1;
  /** Main must supply the real admitted CLI allocation; HTTP budget:null is not one. */
  readonly budget: CliObservedBudget;
  readonly signal: AbortSignal;
  readonly assertCurrent: () => Promise<void>;
  readonly decodeImage: (bytes: Uint8Array) => Omit<CliImageBytes, 'bytes'>;
  readonly onUsage?: (usage: GenerationUsage, eventId: string) => void;
  readonly onVisibleRound?: (eventId: string) => void;
}
export interface CodexImageDependencies {
  readonly managedAuth?: CodexManagedAuthService | (() => CodexManagedAuthService);
  readonly dedicatedAuth?: CodexDedicatedAuthResolver | (() => CodexDedicatedAuthResolver);
  readonly resolveCommand?: typeof resolveCodexCommand;
  readonly version?: typeof codexVersion;
  readonly createProfile?: typeof createCodexProfile;
  readonly openProfile?: typeof openCodexProfile;
  /** Controlled fixture only; production retains the selected OpenAI provider. */
  readonly modelProvider?: string;
}
const imageByteLimit = 25 * 1024 * 1024;
const samePath = (left: string, right: string) => {
  const normalize = (value: string) =>
    process.platform === 'win32' ? realpathSync.native(value).toLowerCase() : realpathSync(value);
  return normalize(left) === normalize(right);
};

/** Read the exact returned artifact, never scan a CLI home/history for images. */
export async function readCodexImageArtifact(
  root: string,
  savedPath: string,
  decodeImage: CodexImageActionInput['decodeImage'],
): Promise<CliImageBytes> {
  const bytes = await readOwnedBytes(root, savedPath, imageByteLimit);
  const detected = bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    ? 'image/png'
    : bytes[0] === 255 && bytes[1] === 216
      ? 'image/jpeg'
      : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
        ? 'image/webp'
        : null;
  if (!detected) throw new CodexCliError('codex-image-content-invalid');
  const decoded = decodeImage(bytes);
  if (
    decoded.mimeType !== detected ||
    !Number.isSafeInteger(decoded.width) ||
    !Number.isSafeInteger(decoded.height) ||
    decoded.width <= 0 ||
    decoded.height <= 0 ||
    decoded.width * decoded.height > 100_000_000
  )
    throw new CodexCliError('codex-image-content-invalid');
  return { bytes, ...decoded };
}

async function readOwnedBytes(root: string, file: string, maxBytes: number): Promise<Buffer> {
  if (!path.isAbsolute(file) || !path.isAbsolute(root))
    throw new CodexCliError('codex-image-artifact-path-invalid');
  root = path.resolve(root);
  file = path.resolve(file);
  try {
    assertWithinProject(root, file);
  } catch {
    throw new CodexCliError('codex-image-artifact-outside-root');
  }
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw new CodexCliError('codex-image-artifact-path-invalid');
  let current = root;
  const parts = ['', ...relative.split(path.sep)];
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const entry = await lstat(current);
    if (entry.isSymbolicLink() || (index < parts.length - 1 && !entry.isDirectory()))
      throw new CodexCliError('codex-image-artifact-link-denied');
  }
  assertWithinProject(root, file);
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size <= 0 || before.size > maxBytes)
      throw new CodexCliError('codex-image-artifact-size-invalid');
    const bytes = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const next = await handle.read(bytes, count, bytes.length - count, count);
      if (!next.bytesRead) break;
      count += next.bytesRead;
    }
    const after = await handle.stat(),
      entry = await lstat(file);
    assertWithinProject(root, file);
    if (
      count !== before.size ||
      entry.isSymbolicLink() ||
      entry.dev !== before.dev ||
      entry.ino !== before.ino ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs
    )
      throw new CodexCliError('codex-image-artifact-changed');
    return bytes.subarray(0, count);
  } finally {
    await handle.close();
  }
}

/** Exactly one owned image invocation under the existing task/attempt authority.
 * This does not revive the retired general-purpose Codex connection. */
export async function executeCodexImageOperation(
  input: CodexImageActionInput,
  deps: CodexImageDependencies = {},
): Promise<CliImageOperationResult> {
  if (input.target.protocol === 'antigravity-cli') throw new CodexCliError(AGY_IMAGE_UNSUPPORTED);
  if (input.target.protocol !== 'codex-cli')
    throw new CodexCliError('codex-image-target-protocol-invalid');
  const budget = cliObservedBudgetSchema.parse(input.budget);
  const signal = input.signal;
  const check = async () => {
    signal.throwIfAborted();
    await input.assertCurrent();
    signal.throwIfAborted();
  };
  await check();
  const target = { ...input.target };
  if (!target.cliConfigRef?.trim()) throw new CodexCliError('codex-image-auth-reference-required');
  const command = (deps.resolveCommand ?? resolveCodexCommand)(target.cliExecutable);
  const profile = await (deps.createProfile ?? createCodexProfile)(
    command,
    target.cliConfigRef,
    signal,
    {
      managedAuth: deps.managedAuth ?? getDesktopCodexManagedAuth,
      dedicatedAuth: deps.dedicatedAuth ?? getDesktopCodexDedicatedLogin,
    },
  );
  let rpc: Awaited<ReturnType<typeof openCodexProfile>> | undefined;
  let primary: unknown;
  let result: CliImageOperationResult | undefined;
  try {
    const version = await (deps.version ?? codexVersion)(command, profile.env, signal);
    rpc = await (deps.openProfile ?? openCodexProfile)(command, profile, signal, version);
    const activeSignal = profile.authentication
      ? AbortSignal.any([signal, profile.authentication.signal])
      : signal;
    const assertCurrent = async () => {
      activeSignal.throwIfAborted();
      await profile.assertAuthenticationCurrent?.(activeSignal);
      await check();
    };
    await assertCurrent();
    if (!(await codexAccountPresent(rpc, activeSignal)))
      throw new CodexCliError('codex-not-authenticated');
    const model = (await readCodexCatalog(rpc, activeSignal)).find(
      (row) => row.id === target.modelId,
    );
    if (!model) throw new CodexCliError('codex-selected-model-not-in-catalog');
    const capabilities = record(
      await rpc.request('modelProvider/capabilities/read', {}, activeSignal),
    );
    if (capabilities.imageGeneration !== true)
      throw new CodexCliError('codex-image-provider-unsupported');
    const schema = await readOwnedBytes(
      profile.root,
      path.join(profile.root, 'protocol-schema', 'v2', 'ItemCompletedNotification.json'),
      8 * 1024 * 1024,
    );
    qualifyCodexImageProtocol(JSON.parse(schema.toString('utf8')));
    profile.managedAuthentication?.bindRun(activeSignal);
    result = await runCodexImageOperation(
      rpc,
      {
        identity: input.identity,
        prompt: input.prompt,
        requestedCount: input.requestedCount,
        model,
        modelProvider: deps.modelProvider ?? 'openai',
        cwd: profile.cwd,
        budget,
        signal: activeSignal,
      },
      {
        assertCurrent,
        samePath,
        closeTransport: () => rpc!.close(),
        qualifyThread: async (threadId) => {
          const result = record(
            await rpc!.request('experimentalFeature/list', { threadId }, activeSignal),
          );
          if (!Array.isArray(result.data) || result.nextCursor != null)
            throw new CodexCliError('codex-image-feature-face-unqualified');
          const states = new Map(
            result.data.map((raw) => {
              const entry = record(raw);
              return [string(entry.name), entry.enabled];
            }),
          );
          if (
            states.get('image_generation') !== true ||
            states.get('shell_tool') !== false ||
            states.get('code_mode_host') !== true
          )
            throw new CodexCliError('codex-image-feature-face-unqualified');
          for (const override of CODEX_ISOLATION_OVERRIDES) {
            const match = /^features\.([a-z_]+)=false$/.exec(override);
            if (
              match &&
              !['image_generation', 'unified_exec'].includes(match[1]) &&
              states.has(match[1]) &&
              states.get(match[1]) !== false
            )
              throw new CodexCliError('codex-image-feature-face-unqualified');
          }
          await assertCurrent();
        },
        readArtifact: (savedPath) =>
          readCodexImageArtifact(profile.root, savedPath, input.decodeImage),
        onUsage: input.onUsage,
        onVisibleRound: input.onVisibleRound,
      },
    );
  } catch (error) {
    primary = error;
  } finally {
    try {
      await rpc?.close();
    } catch (error) {
      if (primary === undefined) primary = error;
    }
    try {
      await profile.cleanup();
    } catch (error) {
      if (primary === undefined) primary = error;
    }
  }
  if (primary !== undefined) {
    if (result)
      return {
        ...result,
        state: 'unknown',
        usageComplete: false,
        error: result.error ?? 'codex-image-owned-close-failed',
      };
    throw primary;
  }
  return result!;
}
