import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyAtlas, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  readManagedAtlasAsset,
  readManagedAtlasAssets,
  type AtlasFileCapture,
  type AtlasImageDecoder,
} from '@closure/creative-domains/atlas/managedAssets';

const observed = vi.hoisted(() => ({ opened: [] as string[] }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    openSync(
      file: Parameters<typeof fs.openSync>[0],
      flags: Parameters<typeof fs.openSync>[1],
      mode?: Parameters<typeof fs.openSync>[2],
    ) {
      observed.opened.push(String(file));
      return fs.openSync(file, flags, mode);
    },
  };
});
vi.mock('electron', () => ({ nativeImage: { createFromBuffer: vi.fn() } }));

// Decoder is an explicit external fixture, NOT nativeImage/GUI decode proof.
// openSync is only observed: actual ordinary files, FDs, reads and SHA remain real.
// The admitted unit config omits stock DB setup; this boundary never opens DB.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1EAAAAASUVORK5CYII=',
  'base64',
);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const decodeFixture: AtlasImageDecoder = (bytes) => {
  if (!Buffer.from(bytes).equals(png)) throw new Error('decode-fixture-rejected');
  return { mediaType: 'image/png', width: 1, height: 1 };
};
const root = mkdtempSync(path.join(tmpdir(), 'atlas-managed-image-read-'));
const project = path.join(root, 'work');
const outside = path.join(root, 'outside');
const assetFile = path.join(project, 'maps', 'assets', 'base.png');
let active = true;
let capture: AtlasFileCapture;
let workspace: AtlasWorkspace;

beforeEach(() => {
  rmSync(project, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
  mkdirSync(path.dirname(assetFile), { recursive: true });
  mkdirSync(outside);
  allowPath(project);
  active = true;
  capture = {
    projectId: 'registry-a',
    workId: 'novel-a',
    projectPath: project,
    assertCurrent() {
      if (!active) throw new Error('source-revoked');
    },
  };
  workspace = createEmptyAtlas(capture.projectId);
  workspace.revision = 7;
  workspace.assets.base = {
    assetId: 'base',
    version: 2,
    relativePath: 'assets/base.png',
    mediaType: 'image/png',
    contentDigest: digest(png),
    byteSize: png.length,
    origin: 'author',
  };
  writeFileSync(assetFile, png);
  observed.opened.length = 0;
});
afterAll(() => {
  revokePath(project);
  rmSync(root, { recursive: true, force: true });
});

describe('Atlas single managed image read', () => {
  it('returns exact declared bytes locator and live witness without reading unrelated assets', async () => {
    workspace.assets.unrelated = {
      ...workspace.assets.base,
      assetId: 'unrelated',
      relativePath: 'assets/unrelated.png',
    };
    const decode = vi.fn(decodeFixture);
    const result = await readManagedAtlasAsset(workspace, capture, 'base', decode);
    expect(Buffer.from(result.bytes)).toEqual(png);
    expect(result.locator).toEqual({
      projectId: 'registry-a',
      workId: 'novel-a',
      atlasRevision: 7,
      assetId: 'base',
      version: 2,
      relativePath: 'assets/base.png',
      mediaType: 'image/png',
      width: 1,
      height: 1,
      contentDigest: digest(png),
      byteSize: png.length,
    });
    result.assertCurrent();
    expect([...new Set(observed.opened)]).toEqual([assetFile]);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(result).not.toHaveProperty('assetBytes');
  });
  it('rejects unregistered inherited and path-shaped asset ids before file access', async () => {
    for (const id of ['unknown', 'toString', 'constructor', 'assets/base.png']) {
      await expect(readManagedAtlasAsset(workspace, capture, id, decodeFixture)).rejects.toThrow(
        'not-declared',
      );
    }
    expect(observed.opened).toEqual([]);
  });
  it('rejects a foreign project before opening or decoding an image', async () => {
    workspace.projectId = 'registry-b';
    const decode = vi.fn(decodeFixture);
    await expect(readManagedAtlasAsset(workspace, capture, 'base', decode)).rejects.toThrow(
      'project-mismatch',
    );
    expect(observed.opened).toEqual([]);
    expect(decode).not.toHaveBeenCalled();
  });
  it('rejects selected source hash changes before decode after decode and on live recheck', async () => {
    writeFileSync(assetFile, Buffer.alloc(png.length));
    const decode = vi.fn(decodeFixture);
    await expect(readManagedAtlasAsset(workspace, capture, 'base', decode)).rejects.toThrow(
      'content-mismatch',
    );
    expect(decode).not.toHaveBeenCalled();
    writeFileSync(assetFile, png);
    await expect(
      readManagedAtlasAsset(workspace, capture, 'base', async (bytes) => {
        writeFileSync(assetFile, Buffer.alloc(png.length));
        return decodeFixture(bytes);
      }),
    ).rejects.toThrow('content-mismatch');
    writeFileSync(assetFile, png);
    const result = await readManagedAtlasAsset(workspace, capture, 'base', decodeFixture);
    writeFileSync(assetFile, Buffer.alloc(png.length));
    expect(() => result.assertCurrent()).toThrow('content-mismatch');
  });
  it('rejects selected path escape and a junction parent without touching outside bytes', async () => {
    workspace.assets.base.relativePath = '../outside.png';
    await expect(readManagedAtlasAsset(workspace, capture, 'base', decodeFixture)).rejects.toThrow(
      'path-or-byte-bound',
    );
    workspace.assets.base.relativePath = 'assets/base.png';
    writeFileSync(path.join(outside, 'base.png'), png);
    rmSync(path.dirname(assetFile), { recursive: true });
    symlinkSync(outside, path.dirname(assetFile), 'junction');
    await expect(
      readManagedAtlasAsset(workspace, capture, 'base', decodeFixture),
    ).rejects.toThrow();
    expect(observed.opened).toEqual([]);
    expect(readFileSync(path.join(outside, 'base.png'))).toEqual(png);
  });
  it('rejects declared MIME and decoder dimension mismatches', async () => {
    workspace.assets.base.mediaType = 'image/jpeg';
    await expect(readManagedAtlasAsset(workspace, capture, 'base', decodeFixture)).rejects.toThrow(
      'media-mismatch',
    );
    workspace.assets.base.mediaType = 'image/png';
    await expect(
      readManagedAtlasAsset(workspace, capture, 'base', () => ({
        mediaType: 'image/png',
        width: 2,
        height: 1,
      })),
    ).rejects.toThrow('decode-mismatch');
  });
  it('preserves current work guards at entry across decode and in the returned witness', async () => {
    active = false;
    await expect(readManagedAtlasAsset(workspace, capture, 'base', decodeFixture)).rejects.toThrow(
      'source-revoked',
    );
    expect(observed.opened).toEqual([]);
    active = true;
    await expect(
      readManagedAtlasAsset(workspace, capture, 'base', async (bytes) => {
        const result = decodeFixture(bytes);
        active = false;
        return result;
      }),
    ).rejects.toThrow('source-revoked');
    active = true;
    const result = await readManagedAtlasAsset(workspace, capture, 'base', decodeFixture);
    active = false;
    expect(() => result.assertCurrent()).toThrow('source-revoked');
  });
  it('rejects cancellation before reading and across decoder await', async () => {
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      readManagedAtlasAsset(workspace, capture, 'base', decodeFixture, aborted.signal),
    ).rejects.toThrow();
    expect(observed.opened).toEqual([]);
    const during = new AbortController();
    await expect(
      readManagedAtlasAsset(
        workspace,
        capture,
        'base',
        async (bytes) => {
          const result = decodeFixture(bytes);
          during.abort();
          return result;
        },
        during.signal,
      ),
    ).rejects.toThrow();
  });
  it('rejects a missing selected file and matching-hash content that is not an image', async () => {
    const decode = vi.fn(decodeFixture);
    rmSync(assetFile);
    await expect(readManagedAtlasAsset(workspace, capture, 'base', decode)).rejects.toThrow();
    const invalid = Buffer.from('not-an-image');
    workspace.assets.base.byteSize = invalid.length;
    workspace.assets.base.contentDigest = digest(invalid);
    writeFileSync(assetFile, invalid);
    await expect(readManagedAtlasAsset(workspace, capture, 'base', decode)).rejects.toThrow(
      'invalid-format',
    );
    expect(decode).not.toHaveBeenCalled();
  });
  it('retains full archive reading and final witness checks for every declared member', async () => {
    const second = path.join(project, 'maps', 'assets', 'second.png');
    writeFileSync(second, png);
    workspace.assets.second = {
      ...workspace.assets.base,
      assetId: 'second',
      relativePath: 'assets/second.png',
    };
    const decode = vi.fn(decodeFixture);
    const result = await readManagedAtlasAssets(workspace, capture, decode);
    expect(Object.keys(result.assetBytes)).toEqual(['base', 'second']);
    expect(result.locators.map((item) => item.assetId)).toEqual(['base', 'second']);
    expect([...new Set(observed.opened)].sort()).toEqual([assetFile, second].sort());
    expect(decode).toHaveBeenCalledTimes(2);
    writeFileSync(second, Buffer.alloc(png.length));
    expect(() => result.assertCurrent()).toThrow('content-mismatch');
  });
});
