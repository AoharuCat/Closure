import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createNodeFallbackHostPathsPort,
  registerHostPathsPort,
  resetHostPathsPortForTest,
} from '@closure/shell-core/core/hostPathsPort';
import { resolveRuntimeResourcesRoot } from '../src/model/devRuntimeResourcesRoot';
import { admitEmbeddingRuntimeFromRoots } from '../src/model/localEmbedding/owner/admission';
import {
  EMBEDDING_RUNTIME_ENTRY,
  type EmbeddingRuntimeCatalog,
} from '../src/model/localEmbedding/owner/runtimeCatalog';
import {
  getBundledEmbeddingRuntimeRoot,
  getManagedUserDataEmbeddingRuntimeRoot,
  resolveEmbeddingRuntimeRoot,
} from '../src/model/localEmbedding/owner/runtimeRootResolver';

const tempDirs: string[] = [];
const originalDevResourcesEnv = process.env.CLOSURE_DEV_RESOURCES_ROOT;
const originalDefaultAppDescriptor = Object.getOwnPropertyDescriptor(process, 'defaultApp');
const HOST_PLATFORM = process.platform as EmbeddingRuntimeCatalog['platform'];
const HOST_ARCH = process.arch as EmbeddingRuntimeCatalog['arch'];

function makeDirLink(target: string, linkPath: string): void {
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function makeTempRoot(prefix: string): string {
  const raw = mkdtempSync(path.join(os.tmpdir(), prefix));
  const canonical =
    typeof realpathSync.native === 'function' ? realpathSync.native(raw) : realpathSync(raw);
  tempDirs.push(canonical);
  return canonical;
}

function writeSyntheticRuntime(
  runtimeDir: string,
  platform: EmbeddingRuntimeCatalog['platform'],
  arch: EmbeddingRuntimeCatalog['arch'],
): EmbeddingRuntimeCatalog {
  const nativeFile =
    platform === 'win32'
      ? `node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}/onnxruntime_binding.node`
      : `node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}/onnxruntime_binding.node`;
  const entries: Array<{ rel: string; content: string }> = [
    { rel: EMBEDDING_RUNTIME_ENTRY, content: 'export const env = { version: "4.3.2" };\n' },
    { rel: nativeFile, content: 'synthetic-native-payload' },
  ];
  const files = entries.map(({ rel, content }) => {
    const abs = path.join(runtimeDir, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    const buf = Buffer.from(content, 'utf8');
    return {
      path: rel,
      size: buf.byteLength,
      sha256: createHash('sha256').update(buf).digest('hex'),
    };
  });
  return {
    targetKey: `${platform}-${arch}` as EmbeddingRuntimeCatalog['targetKey'],
    platform,
    arch,
    entry: EMBEDDING_RUNTIME_ENTRY,
    checksumCalibrated: true,
    missingArtifacts: [],
    files,
  };
}

afterEach(() => {
  resetHostPathsPortForTest();
  if (originalDevResourcesEnv === undefined) delete process.env.CLOSURE_DEV_RESOURCES_ROOT;
  else process.env.CLOSURE_DEV_RESOURCES_ROOT = originalDevResourcesEnv;
  if (originalDefaultAppDescriptor) {
    Object.defineProperty(process, 'defaultApp', originalDefaultAppDescriptor);
  } else {
    delete (process as unknown as Record<string, unknown>).defaultApp;
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('dev runtime resources & local-embedding ancestor symlink normalization', () => {
  it('allows dev ancestor junction for CLOSURE_DEV_RESOURCES_ROOT and userDataRoot while enforcing SHA-256 admission', async () => {
    const sandbox = makeTempRoot('closure-dev-link-');
    const realPrivate = path.join(sandbox, 'private-repo', '.trellis');
    const workspace = path.join(sandbox, 'workspace');
    mkdirSync(realPrivate, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const linkedTrellis = path.join(workspace, '.trellis');
    makeDirLink(realPrivate, linkedTrellis);

    const realResources = path.join(realPrivate, 'stable', 'app', 'resources');
    const bundledRuntime = getBundledEmbeddingRuntimeRoot(realResources);
    const catalog = writeSyntheticRuntime(bundledRuntime, HOST_PLATFORM, HOST_ARCH);

    // 1. Unpackaged dev launch with CLOSURE_DEV_RESOURCES_ROOT traversing workspace/.trellis junction.
    registerHostPathsPort(createNodeFallbackHostPathsPort({ isPackaged: false }));
    process.env.CLOSURE_DEV_RESOURCES_ROOT = path.join(linkedTrellis, 'stable', 'app', 'resources');

    const resolvedResources = resolveRuntimeResourcesRoot();
    expect(resolvedResources).toBe(realResources);

    const bundledAdmission = await admitEmbeddingRuntimeFromRoots({
      bundledRoot: getBundledEmbeddingRuntimeRoot(resolvedResources),
      platform: process.platform,
      arch: process.arch,
      catalog,
    });
    expect(bundledAdmission.root.source).toBe('bundled');
    expect(bundledAdmission.admission.directory).toBe(bundledRuntime);

    // 2. Unpackaged dev userDataRoot under symlinked ancestor (.trellis/tmp-profile/userData).
    const realUserData = path.join(realPrivate, 'tmp-profile', 'userData');
    const managedRuntime = getManagedUserDataEmbeddingRuntimeRoot(
      realUserData,
      HOST_PLATFORM,
      HOST_ARCH,
    );
    const userCatalog = writeSyntheticRuntime(managedRuntime, HOST_PLATFORM, HOST_ARCH);
    const linkedUserData = path.join(linkedTrellis, 'tmp-profile', 'userData');

    const userAdmission = await admitEmbeddingRuntimeFromRoots({
      bundledRoot: path.join(sandbox, 'missing-bundled'),
      userDataRoot: linkedUserData,
      platform: process.platform,
      arch: process.arch,
      catalog: userCatalog,
    });
    expect(userAdmission.root.source).toBe('userData');
    expect(userAdmission.admission.directory).toBe(managedRuntime);
  });

  it('rejects symlink/junction on runtime directory itself, internal subdir, userDataRoot, or CLOSURE_DEV_RESOURCES_ROOT itself', async () => {
    const sandbox = makeTempRoot('closure-dev-link-deny-');
    const realTarget = path.join(sandbox, 'real-runtime');
    const catalog = writeSyntheticRuntime(realTarget, HOST_PLATFORM, HOST_ARCH);

    registerHostPathsPort(createNodeFallbackHostPathsPort({ isPackaged: false }));

    // Case A: local-embedding/runtime itself is a junction -> MUST be rejected.
    const resourcesWithLinkedRuntime = path.join(sandbox, 'res-linked-runtime');
    mkdirSync(path.join(resourcesWithLinkedRuntime, 'local-embedding'), { recursive: true });
    const linkedRuntimeDir = getBundledEmbeddingRuntimeRoot(resourcesWithLinkedRuntime);
    makeDirLink(realTarget, linkedRuntimeDir);

    const rejectedRuntime = await resolveEmbeddingRuntimeRoot({
      bundledRoot: linkedRuntimeDir,
      platform: process.platform,
      arch: process.arch,
      catalog,
    });
    expect(rejectedRuntime).toBeNull();
    await expect(
      admitEmbeddingRuntimeFromRoots({
        bundledRoot: linkedRuntimeDir,
        platform: process.platform,
        arch: process.arch,
        catalog,
      }),
    ).rejects.toMatchObject({ code: 'artifact-invalid' });

    // Case B: internal subdirectory inside runtime is a junction -> MUST be rejected.
    const resourcesWithLinkedInner = path.join(sandbox, 'res-linked-inner');
    const innerRuntimeDir = getBundledEmbeddingRuntimeRoot(resourcesWithLinkedInner);
    mkdirSync(innerRuntimeDir, { recursive: true });
    const externalNodeModules = path.join(sandbox, 'ext-node-modules');
    writeSyntheticRuntime(externalNodeModules, HOST_PLATFORM, HOST_ARCH);
    makeDirLink(
      path.join(externalNodeModules, 'node_modules'),
      path.join(innerRuntimeDir, 'node_modules'),
    );

    const rejectedInner = await resolveEmbeddingRuntimeRoot({
      bundledRoot: innerRuntimeDir,
      platform: process.platform,
      arch: process.arch,
      catalog,
    });
    expect(rejectedInner).toBeNull();

    // Case C: userDataRoot itself is a junction -> MUST NOT be canonicalized and MUST be rejected.
    const realUserData = path.join(sandbox, 'real-userdata');
    const managedRuntime = getManagedUserDataEmbeddingRuntimeRoot(
      realUserData,
      HOST_PLATFORM,
      HOST_ARCH,
    );
    const userCatalog = writeSyntheticRuntime(managedRuntime, HOST_PLATFORM, HOST_ARCH);
    const directLinkedUserData = path.join(sandbox, 'direct-linked-userdata');
    makeDirLink(realUserData, directLinkedUserData);

    const rejectedDirectUserData = await resolveEmbeddingRuntimeRoot({
      userDataRoot: directLinkedUserData,
      platform: HOST_PLATFORM,
      arch: HOST_ARCH,
      catalog: userCatalog,
    });
    expect(rejectedDirectUserData).toBeNull();

    // Case D: CLOSURE_DEV_RESOURCES_ROOT itself is a junction -> MUST NOT be canonicalized,
    // and downstream admission MUST reject it.
    const realDirectResources = path.join(sandbox, 'real-direct-resources');
    const directRuntime = getBundledEmbeddingRuntimeRoot(realDirectResources);
    const directCatalog = writeSyntheticRuntime(directRuntime, HOST_PLATFORM, HOST_ARCH);
    const directLinkedResources = path.join(sandbox, 'direct-linked-resources');
    makeDirLink(realDirectResources, directLinkedResources);

    process.env.CLOSURE_DEV_RESOURCES_ROOT = directLinkedResources;
    const resolvedDirectResources = resolveRuntimeResourcesRoot();
    expect(resolvedDirectResources).toBe(path.resolve(directLinkedResources));
    expect(resolvedDirectResources).not.toBe(realDirectResources);

    const rejectedDirectResources = await resolveEmbeddingRuntimeRoot({
      bundledRoot: getBundledEmbeddingRuntimeRoot(resolvedDirectResources),
      platform: HOST_PLATFORM,
      arch: HOST_ARCH,
      catalog: directCatalog,
    });
    expect(rejectedDirectResources).toBeNull();
  });

  it('never normalizes dev ancestor symlinks in packaged builds', async () => {
    const sandbox = makeTempRoot('closure-pkg-link-');
    const realPrivate = path.join(sandbox, 'private-repo', '.trellis');
    const workspace = path.join(sandbox, 'workspace');
    mkdirSync(realPrivate, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const linkedTrellis = path.join(workspace, '.trellis');
    makeDirLink(realPrivate, linkedTrellis);

    const packagedResources = path.join(sandbox, 'packaged-resources');
    const realUserData = path.join(realPrivate, 'profile', 'userData');
    const managedRuntime = getManagedUserDataEmbeddingRuntimeRoot(
      realUserData,
      HOST_PLATFORM,
      HOST_ARCH,
    );
    const catalog = writeSyntheticRuntime(managedRuntime, HOST_PLATFORM, HOST_ARCH);

    delete (process as unknown as Record<string, unknown>).defaultApp;
    registerHostPathsPort(
      createNodeFallbackHostPathsPort({ isPackaged: true, resourcesPath: packagedResources }),
    );
    process.env.CLOSURE_DEV_RESOURCES_ROOT = path.join(linkedTrellis, 'app', 'resources');

    expect(resolveRuntimeResourcesRoot()).toBe(packagedResources);

    const packagedResult = await resolveEmbeddingRuntimeRoot({
      userDataRoot: path.join(linkedTrellis, 'profile', 'userData'),
      platform: process.platform,
      arch: process.arch,
      catalog,
    });
    expect(packagedResult).toBeNull();
  });
});
