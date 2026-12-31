import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetRef } from '@closure/shared-contracts/atlas';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  installAtlasManagedImage,
  type AtlasManagedAssetInstallInput,
} from '@closure/creative-domains/atlas/managedAssetInstall';
import { ATLAS_IMAGE_LIMITS, type AtlasImageDecoder } from '@closure/creative-domains/atlas/managedAssets';

const external = vi.hoisted(() => ({
  events: [] as string[],
  stageFds: new Set<number>(),
  fsyncError: false,
  closeError: false,
  linkError: false,
  cleanupError: false,
  collide: false,
  afterLink: undefined as undefined | (() => void),
}));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const fault = (message: string) => Object.assign(new Error(message), { code: 'EIO' });
  return {
    ...actual,
    openSync(
      file: Parameters<typeof actual.openSync>[0],
      flags: Parameters<typeof actual.openSync>[1],
      mode?: Parameters<typeof actual.openSync>[2],
    ) {
      const fd = actual.openSync(file, flags, mode);
      if (flags === 'wx' && String(file).includes('.incoming-')) {
        external.stageFds.add(fd);
        external.events.push('wx');
      }
      return fd;
    },
    fsyncSync(fd: number) {
      actual.fsyncSync(fd);
      external.events.push('fsync');
      if (external.fsyncError) throw fault('external-fsync-EIO');
    },
    closeSync(fd: number) {
      const stage = external.stageFds.delete(fd);
      actual.closeSync(fd);
      if (stage) {
        external.events.push('close');
        if (external.closeError) throw fault('external-close-EIO');
      }
    },
    linkSync(
      from: Parameters<typeof actual.linkSync>[0],
      to: Parameters<typeof actual.linkSync>[1],
    ) {
      if (external.linkError) throw fault('external-link-EIO');
      if (external.collide) actual.writeFileSync(to, Buffer.from('concurrent unrelated bytes'));
      actual.linkSync(from, to);
      external.events.push('link');
      external.afterLink?.();
    },
    unlinkSync(file: Parameters<typeof actual.unlinkSync>[0]) {
      if (external.cleanupError && String(file).includes('.incoming-'))
        throw fault('external-cleanup-EIO');
      return actual.unlinkSync(file);
    },
  };
});
vi.mock('electron', () => ({
  nativeImage: {
    createFromBuffer() {
      throw new Error('nativeImage-not-executed-in-unit-fixture');
    },
  },
}));

// Decoder, authority callbacks and narrowly injected I/O errors are explicit external fixtures.
// Ordinary files/FDs/SHA, successful fsync/close/link and exclusive installation remain real.
// No Main-native permission, image decode or GUI proof is claimed. Stock DB setup is omitted.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1EAAAAASUVORK5CYII=',
  'base64',
);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const decodeFixture: AtlasImageDecoder = (bytes) => {
  if (!Buffer.from(bytes).equals(png)) throw new Error('external-decode-fixture-rejected');
  return { mediaType: 'image/png', width: 1, height: 1 };
};
const root = fs.mkdtempSync(path.join(tmpdir(), 'atlas-managed-image-install-'));
const project = path.join(root, 'work');
const outside = path.join(root, 'outside');
const assetId = 'fileasset-' + 'a'.repeat(48);
const file = path.join(project, 'maps', 'assets', assetId + '.png');
let active = true,
  dispatching = true,
  attempted = true;
let notifications: string[] = [];
function input(): AtlasManagedAssetInstallInput {
  const asset: AssetRef = {
    assetId,
    version: 0,
    relativePath: `assets/${assetId}.png`,
    mediaType: 'image/png',
    contentDigest: digest(png),
    byteSize: png.length,
    origin: 'explicit unit input fixture',
  };
  return {
    capture: {
      projectId: 'registry-a',
      workId: 'work-a',
      projectPath: project,
      assertCurrent() {
        if (!active) throw new Error('source-fixture-revoked');
      },
    },
    asset,
    bytes: Buffer.from(png),
    width: 1,
    height: 1,
    decodeImage: decodeFixture,
    checkDispatched() {
      if (!dispatching || !attempted) throw new Error('dispatch-or-attempt-fixture-missing');
    },
    registerOwnedWrite(target) {
      if (!active || !dispatching || !attempted) throw new Error('owned-write-fixture-refused');
      notifications.push(target);
      external.events.push('owned');
    },
  };
}
function stagingFiles(): string[] {
  return fs.existsSync(path.dirname(file))
    ? fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.incoming-'))
    : [];
}
beforeEach(() => {
  external.fsyncError = false;
  external.closeError = false;
  external.linkError = false;
  external.cleanupError = false;
  external.collide = false;
  external.afterLink = undefined;
  external.stageFds.clear();
  external.events.length = 0;
  fs.rmSync(project, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
  fs.mkdirSync(project);
  fs.mkdirSync(outside);
  allowPath(project);
  active = true;
  dispatching = true;
  attempted = true;
  notifications = [];
});
afterAll(() => {
  external.cleanupError = false;
  external.closeError = false;
  revokePath(project);
  fs.rmSync(root, { recursive: true, force: true });
});

describe('Atlas managed image install', () => {
  it('creates fresh ordinary managed bytes with real fsync close exclusive link and witness', async () => {
    expect(fs.existsSync(path.join(project, 'maps'))).toBe(false);
    const result = await installAtlasManagedImage(input());
    expect(result.disposition).toBe('created');
    expect(result.assetId).toBe(assetId);
    expect(result.contentDigest).toBe(digest(png));
    expect(result.byteSize).toBe(png.length);
    expect(fs.readFileSync(file)).toEqual(png);
    expect(fs.lstatSync(file).nlink).toBe(1);
    expect(external.events).toEqual(['wx', 'fsync', 'close', 'owned', 'link']);
    expect(notifications).toEqual([file]);
    expect(stagingFiles()).toEqual([]);
    result.assertCurrent();
  });

  it('reuses exact existing bytes without rewriting notifying or changing file identity', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, png);
    const before = fs.lstatSync(file, { bigint: true });
    const result = await installAtlasManagedImage(input());
    expect(result.disposition).toBe('reused');
    expect(external.events).toEqual([]);
    expect(notifications).toEqual([]);
    const after = fs.lstatSync(file, { bigint: true });
    expect([after.ino, after.mtimeNs, after.size]).toEqual([
      before.ino,
      before.mtimeNs,
      before.size,
    ]);
    result.assertCurrent();
  });

  it('copies Buffer bytes descriptors and dimensions before asynchronous decode', async () => {
    const value = input();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let first = true;
    value.decodeImage = async (bytes) => {
      if (first) {
        first = false;
        entered();
        await gate;
      }
      return decodeFixture(bytes);
    };
    const pending = installAtlasManagedImage(value);
    await ready;
    value.bytes.fill(0);
    value.asset.contentDigest = 'b'.repeat(64);
    value.asset.relativePath = '../escape.png';
    value.width = 2;
    release();
    const result = await pending;
    expect(result.disposition).toBe('created');
    expect(fs.readFileSync(file)).toEqual(png);
    result.assertCurrent();
  });

  it('requires real capture dispatch attempt and both callback seams before effects', async () => {
    for (const missing of ['checkDispatched', 'registerOwnedWrite'] as const) {
      const value = input();
      delete (value as unknown as Record<string, unknown>)[missing];
      await expect(installAtlasManagedImage(value)).rejects.toThrow('callbacks-required');
    }
    for (const refuse of [
      () => {
        active = false;
      },
      () => {
        dispatching = false;
      },
      () => {
        attempted = false;
      },
    ]) {
      active = true;
      dispatching = true;
      attempted = true;
      refuse();
      await expect(installAtlasManagedImage(input())).rejects.toThrow();
    }
    expect(fs.readdirSync(project)).toEqual([]);
    expect(external.events).toEqual([]);
  });

  it('refuses unsafe identities mismatched declarations dimensions and byte bounds before writes', async () => {
    for (const change of [
      (v: AtlasManagedAssetInstallInput) => {
        v.asset.relativePath = '../escape.png';
      },
      (v: AtlasManagedAssetInstallInput) => {
        v.asset.assetId = 'renderer-choice';
      },
      (v: AtlasManagedAssetInstallInput) => {
        v.asset.contentDigest = 'b'.repeat(64);
      },
      (v: AtlasManagedAssetInstallInput) => {
        v.asset.byteSize++;
      },
      (v: AtlasManagedAssetInstallInput) => {
        v.width = 2;
      },
      (v: AtlasManagedAssetInstallInput) => {
        v.asset.mediaType = 'image/jpeg';
        v.asset.relativePath = `assets/${assetId}.jpg`;
      },
      (v: AtlasManagedAssetInstallInput) => {
        v.bytes = new Uint8Array(ATLAS_IMAGE_LIMITS.bytes + 1);
      },
    ]) {
      const value = input();
      change(value);
      await expect(installAtlasManagedImage(value)).rejects.toThrow();
    }
    expect(fs.readdirSync(project)).toEqual([]);
    expect(external.events).toEqual([]);
  });

  it('requires actual decoder agreement and never substitutes header-only success', async () => {
    const value = input();
    value.decodeImage = () => {
      throw new Error('external-decode-refused');
    };
    await expect(installAtlasManagedImage(value)).rejects.toThrow('external-decode-refused');
    value.decodeImage = () => ({ mediaType: 'image/png', width: 2, height: 1 });
    await expect(installAtlasManagedImage(value)).rejects.toThrow('decode-mismatch');
    delete value.decodeImage;
    await expect(installAtlasManagedImage(value)).rejects.toThrow(
      'nativeImage-not-executed-in-unit-fixture',
    );
    expect(fs.readdirSync(project)).toEqual([]);
  });

  it('refuses a junction parent and a multiply linked destination without changing outside bytes', async () => {
    fs.mkdirSync(path.join(project, 'maps'));
    fs.writeFileSync(path.join(outside, assetId + '.png'), png);
    fs.symlinkSync(outside, path.dirname(file), 'junction');
    await expect(installAtlasManagedImage(input())).rejects.toThrow();
    expect(fs.readFileSync(path.join(outside, assetId + '.png'))).toEqual(png);
    if (process.platform === 'win32') fs.rmdirSync(path.dirname(file));
    else fs.rmSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(path.dirname(file));
    fs.linkSync(path.join(outside, assetId + '.png'), file);
    await expect(installAtlasManagedImage(input())).rejects.toThrow('byte-bound-or-kind');
    expect(fs.readFileSync(file)).toEqual(png);
    expect(notifications).toEqual([]);
  });

  it('live witness refuses changed bytes linked aliases and revoked capture', async () => {
    const result = await installAtlasManagedImage(input());
    fs.writeFileSync(file, Buffer.alloc(png.length));
    expect(() => result.assertCurrent()).toThrow('file-changed');
    fs.writeFileSync(file, png);
    active = false;
    expect(() => result.assertCurrent()).toThrow('source-fixture-revoked');
    active = true;
    fs.linkSync(file, path.join(outside, 'alias.png'));
    expect(() => result.assertCurrent()).toThrow('byte-bound-or-kind');
  });

  it('cancels before entry and after decoder await without creating managed files', async () => {
    const early = new AbortController();
    early.abort(new Error('cancel-fixture'));
    await expect(installAtlasManagedImage({ ...input(), signal: early.signal })).rejects.toThrow(
      'cancel-fixture',
    );
    const late = new AbortController();
    await expect(
      installAtlasManagedImage({
        ...input(),
        signal: late.signal,
        decodeImage: async (bytes) => {
          late.abort(new Error('cancel-after-decode-fixture'));
          return decodeFixture(bytes);
        },
      }),
    ).rejects.toThrow('cancel-after-decode-fixture');
    expect(fs.readdirSync(project)).toEqual([]);
  });

  it('preserves real-close and fsync failure context and cleans only owned staging', async () => {
    external.closeError = true;
    await expect(installAtlasManagedImage(input())).rejects.toThrow('external-close-EIO');
    expect(fs.existsSync(file)).toBe(false);
    expect(stagingFiles()).toEqual([]);
    external.fsyncError = true;
    const error = await installAtlasManagedImage(input()).then(
      () => undefined,
      (failure) => failure,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors.map((item: Error) => item.message)).toEqual([
      'external-fsync-EIO',
      'external-close-EIO',
    ]);
    expect(fs.existsSync(file)).toBe(false);
    expect(stagingFiles()).toEqual([]);
  });

  it('exclusive link preserves a concurrent destination and rejects without overwrite', async () => {
    external.collide = true;
    await expect(installAtlasManagedImage(input())).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(file)).toEqual(Buffer.from('concurrent unrelated bytes'));
    expect(stagingFiles()).toEqual([]);
    expect(notifications).toEqual([file]);
  });

  it('post-link revocation rejects while retaining the actual complete final file', async () => {
    external.afterLink = () => {
      active = false;
    };
    await expect(installAtlasManagedImage(input())).rejects.toThrow('source-fixture-revoked');
    expect(fs.readFileSync(file)).toEqual(png);
    expect(fs.lstatSync(file).nlink).toBe(1);
    expect(stagingFiles()).toEqual([]);
    expect(attempted).toBe(true);
  });

  it('preserves link and cleanup failures together with retained staging evidence', async () => {
    external.linkError = true;
    external.cleanupError = true;
    const error = await installAtlasManagedImage(input()).then(
      () => undefined,
      (failure) => failure,
    );
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors.map((item: Error) => item.message)).toEqual([
      'external-link-EIO',
      'external-cleanup-EIO',
    ]);
    expect(fs.existsSync(file)).toBe(false);
    expect(stagingFiles()).toHaveLength(1);
    expect(attempted).toBe(true);
    external.cleanupError = false;
    for (const name of stagingFiles()) fs.unlinkSync(path.join(path.dirname(file), name));
  });

  it('owned-write refusal after staging propagates without pretending no filesystem attempt', async () => {
    const value = input();
    value.registerOwnedWrite = () => {
      throw new Error('owned-write-fixture-refused');
    };
    await expect(installAtlasManagedImage(value)).rejects.toThrow('owned-write-fixture-refused');
    expect(external.events).toContain('fsync');
    expect(fs.existsSync(file)).toBe(false);
    expect(stagingFiles()).toEqual([]);
    expect(attempted).toBe(true);
  });
});
