import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { decodeAtlasZip, encodeAtlasZip } from '@closure/creative-domains/atlas/archiveCodec';
import { chooseBaseImage, openAtlasArchive, saveAtlasArchive } from '@closure/creative-domains/atlas/fileIo';
import {
  decodeAtlasImageWithNativeImage,
  readManagedAtlasAssets,
  type AtlasFileCapture,
  type AtlasImageDecoder,
} from '@closure/creative-domains/atlas/managedAssets';

const dialogs = vi.hoisted(() => ({ open: vi.fn(), save: vi.fn(), nativeDecode: vi.fn() }));
const ioFault = vi.hoisted(() => ({ renameTo: undefined as string | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    renameSync(from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) {
      // One commit-point I/O fault; real temp write/fsync/close/cleanup still execute.
      if (String(to) === ioFault.renameTo)
        throw Object.assign(new Error('fixture-rename-io-error'), { code: 'EIO' });
      return fs.renameSync(from, to);
    },
  };
});
vi.mock('electron', () => ({
  dialog: { showOpenDialog: dialogs.open, showSaveDialog: dialogs.save },
  nativeImage: { createFromBuffer: dialogs.nativeDecode },
}));
// The admitted unit config excludes stock DB setup: this boundary never opens DB.

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1EAAAAASUVORK5CYII=',
  'base64',
);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
// Explicit decode fixture: proves Main seam checks, NOT Electron/GUI decoding.
const decodeFixture: AtlasImageDecoder = (bytes) => {
  if (!Buffer.from(bytes).equals(png)) throw new Error('decode-fixture-rejected');
  return { mediaType: 'image/png', width: 1, height: 1 };
};
const root = mkdtempSync(path.join(tmpdir(), 'atlas-file-io-'));
const project = path.join(root, 'work');
const external = path.join(root, 'external');
const assetFile = path.join(project, 'maps', 'assets', 'base.png');
const window = {
  isDestroyed: () => false,
  webContents: { isDestroyed: () => false },
} as unknown as BrowserWindow;
let active = true;
let capture: AtlasFileCapture;
let workspace: AtlasWorkspace;

beforeEach(() => {
  rmSync(project, { recursive: true, force: true });
  rmSync(external, { recursive: true, force: true });
  mkdirSync(path.dirname(assetFile), { recursive: true });
  mkdirSync(external);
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
  workspace = {
    schemaVersion: 1,
    projectId: capture.projectId,
    revision: 7,
    domains: {},
    frames: {},
    floors: {},
    objects: {},
    connections: {},
    maps: {},
    layers: {},
    features: {},
    bindings: {},
    history: [],
    receipts: {},
    assets: {
      base: {
        assetId: 'base',
        version: 1,
        relativePath: 'assets/base.png',
        mediaType: 'image/png',
        contentDigest: digest(png),
        byteSize: png.length,
        origin: 'author',
      },
    },
  };
  writeFileSync(assetFile, png);
  writeFileSync(path.join(project, 'project.yaml'), 'id: novel-a\n');
  writeFileSync(path.join(project, 'maps', 'atlas.json'), 'original-native-atlas');
  dialogs.open.mockReset();
  dialogs.save.mockReset();
  dialogs.nativeDecode.mockReset();
  ioFault.renameTo = undefined;
});
afterAll(() => {
  revokePath(project);
  rmSync(root, { recursive: true, force: true });
});

describe('Atlas Main file boundary', () => {
  it('reads declared managed bytes with actual hash and qualified locator', async () => {
    writeFileSync(path.join(project, 'maps', 'assets', 'undeclared.png'), 'not-in-snapshot');
    const result = await readManagedAtlasAssets(workspace, capture, decodeFixture);
    expect(Object.keys(result.assetBytes)).toEqual(['base']);
    expect(Buffer.from(result.assetBytes.base)).toEqual(png);
    expect(result.locators).toEqual([
      {
        projectId: 'registry-a',
        workId: 'novel-a',
        atlasRevision: 7,
        assetId: 'base',
        version: 1,
        relativePath: 'assets/base.png',
        mediaType: 'image/png',
        contentDigest: digest(png),
        byteSize: png.length,
        width: 1,
        height: 1,
      },
    ]);
    result.assertCurrent();
  });
  it('rejects foreign snapshots and path escapes before decoding', async () => {
    const decode = vi.fn(decodeFixture);
    await expect(
      readManagedAtlasAssets({ ...workspace, projectId: 'registry-b' }, capture, decode),
    ).rejects.toThrow('project-mismatch');
    workspace.assets.base.relativePath = '../outside.png';
    await expect(readManagedAtlasAssets(workspace, capture, decode)).rejects.toThrow(
      'path-or-byte-bound',
    );
    expect(decode).not.toHaveBeenCalled();
  });
  it('rejects missing and changed managed assets without substituting imagery', async () => {
    rmSync(assetFile);
    await expect(readManagedAtlasAssets(workspace, capture, decodeFixture)).rejects.toThrow();
    writeFileSync(assetFile, Buffer.alloc(png.length));
    await expect(readManagedAtlasAssets(workspace, capture, decodeFixture)).rejects.toThrow(
      'content-mismatch',
    );
  });
  it('rejects a junction escape under the actual maps directory', async () => {
    const outside = path.join(external, 'assets');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'base.png'), png);
    rmSync(path.dirname(assetFile), { recursive: true });
    symlinkSync(outside, path.dirname(assetFile), 'junction');
    await expect(readManagedAtlasAssets(workspace, capture, decodeFixture)).rejects.toThrow();
    expect(readFileSync(path.join(outside, 'base.png'))).toEqual(png);
  });
  it('rejects cancellation and source revocation across decoder await', async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(
      readManagedAtlasAssets(workspace, capture, decodeFixture, abort.signal),
    ).rejects.toThrow();
    await expect(
      readManagedAtlasAssets(workspace, capture, async (bytes) => {
        const image = decodeFixture(bytes);
        active = false;
        return image;
      }),
    ).rejects.toThrow('source-revoked');
  });
  it('rejects changed source bytes after decoding and mismatched decode dimensions', async () => {
    await expect(
      readManagedAtlasAssets(workspace, capture, async (bytes) => {
        writeFileSync(assetFile, Buffer.alloc(png.length));
        return decodeFixture(bytes);
      }),
    ).rejects.toThrow('content-mismatch');
    writeFileSync(assetFile, png);
    await expect(
      readManagedAtlasAssets(workspace, capture, () => ({
        mediaType: 'image/png',
        width: 2,
        height: 1,
      })),
    ).rejects.toThrow('decode-mismatch');
  });
  it('chooses a base image by Main dialog and returns bytes without a path grant', async () => {
    const file = path.join(external, 'base.bin');
    writeFileSync(file, png);
    dialogs.open.mockResolvedValue({ canceled: false, filePaths: [file] });
    const result = await chooseBaseImage(window, capture, decodeFixture);
    expect(result).toEqual({
      status: 'validated',
      bytes: png,
      mediaType: 'image/png',
      width: 1,
      height: 1,
      contentDigest: digest(png),
      byteSize: png.length,
    });
    expect(result).not.toHaveProperty('filePath');
    expect(readFileSync(path.join(project, 'maps', 'atlas.json'), 'utf8')).toBe(
      'original-native-atlas',
    );
  });
  it('reports chooser cancellation, malformed image and decoder failure truthfully', async () => {
    dialogs.open.mockResolvedValue({ canceled: true, filePaths: [] });
    expect(await chooseBaseImage(window, capture, decodeFixture)).toEqual({ status: 'cancelled' });
    const file = path.join(external, 'bad.png');
    writeFileSync(file, 'not-image');
    dialogs.open.mockResolvedValue({ canceled: false, filePaths: [file] });
    expect((await chooseBaseImage(window, capture, decodeFixture)).status).toBe('rejected');
    writeFileSync(file, png);
    expect(
      (
        await chooseBaseImage(window, capture, () => {
          throw new Error('actual-decoder-failed');
        })
      ).status,
    ).toBe('rejected');
  });
  it('bounds dimensions before calling the decoder and invokes the real Main decoder seam', async () => {
    const giant = Buffer.from(png);
    giant.writeUInt32BE(50_000, 16);
    const file = path.join(external, 'giant.png');
    writeFileSync(file, giant);
    dialogs.open.mockResolvedValue({ canceled: false, filePaths: [file] });
    const decode = vi.fn(decodeFixture);
    expect((await chooseBaseImage(window, capture, decode)).status).toBe('rejected');
    expect(decode).not.toHaveBeenCalled();
    dialogs.nativeDecode.mockReturnValue({ isEmpty: () => true });
    expect(() => decodeAtlasImageWithNativeImage(png)).toThrow('decode-failed');
    expect(dialogs.nativeDecode).toHaveBeenCalledWith(png);
  });
  it('opens an actual ZIP and preserves its original bytes without project writes', async () => {
    const original = await encodeAtlasZip(workspace, { base: png });
    const file = path.join(external, 'atlas.zip');
    writeFileSync(file, original);
    dialogs.open.mockResolvedValue({ canceled: false, filePaths: [file] });
    const result = await openAtlasArchive(window, capture, decodeFixture);
    expect(result.status).toBe('validated');
    expect('originalZip' in result && Buffer.from(result.originalZip!)).toEqual(
      Buffer.from(original),
    );
    expect(readFileSync(path.join(project, 'maps', 'atlas.json'), 'utf8')).toBe(
      'original-native-atlas',
    );
    expect(readdirSync(path.dirname(assetFile))).toEqual(['base.png']);
  });
  it('returns explicit mapping required for a foreign archive with no adoption', async () => {
    const original = await encodeAtlasZip({ ...workspace, projectId: 'registry-b' }, { base: png });
    const file = path.join(external, 'foreign.zip');
    writeFileSync(file, original);
    dialogs.open.mockResolvedValue({ canceled: false, filePaths: [file] });
    const result = await openAtlasArchive(window, capture, decodeFixture);
    expect(result.status).toBe('needs-mapping');
    expect('decoded' in result && result.decoded.status).toBe('mapping-required');
    expect(readFileSync(path.join(project, 'maps', 'atlas.json'), 'utf8')).toBe(
      'original-native-atlas',
    );
    expect(readFileSync(assetFile)).toEqual(png);
  });
  it('preserves a rejected archive and refuses a revoked dialog result', async () => {
    const original = Buffer.from('invalid zip');
    const file = path.join(external, 'bad.zip');
    writeFileSync(file, original);
    dialogs.open.mockResolvedValue({ canceled: false, filePaths: [file] });
    const result = await openAtlasArchive(window, capture, decodeFixture);
    expect(result.status).toBe('rejected');
    expect('originalZip' in result && result.originalZip).toEqual(original);
    dialogs.open.mockImplementation(async () => {
      active = false;
      return { canceled: false, filePaths: [file] };
    });
    expect((await openAtlasArchive(window, capture, decodeFixture)).status).toBe('rejected');
  });
  it('saves a real atomic archive and reopens the completed bytes', async () => {
    const target = path.join(external, 'saved.zip');
    dialogs.save.mockResolvedValue({ canceled: false, filePath: target });
    const result = await saveAtlasArchive(window, capture, async () => workspace, decodeFixture);
    expect(result).toEqual({ status: 'saved', revision: 7, byteSize: readFileSync(target).length });
    const decoded = await decodeAtlasZip(readFileSync(target), capture.projectId);
    expect(decoded.status).toBe('ok');
    if (decoded.status !== 'ok') throw new Error('expected saved ZIP');
    expect(decoded.workspace).toEqual(workspace);
    expect(Buffer.from(decoded.assets.base)).toEqual(png);
    expect(readdirSync(external)).toEqual(['saved.zip']);
  });
  it('cancels save and reports actual write failure while preserving existing files', async () => {
    dialogs.save.mockResolvedValue({ canceled: true });
    expect(await saveAtlasArchive(window, capture, async () => workspace, decodeFixture)).toEqual({
      status: 'cancelled',
    });
    const file = path.join(external, 'output.zip');
    writeFileSync(file, 'original');
    ioFault.renameTo = file;
    dialogs.save.mockResolvedValue({ canceled: false, filePath: file });
    expect(
      (await saveAtlasArchive(window, capture, async () => workspace, decodeFixture)).status,
    ).toBe('rejected');
    expect(readFileSync(file, 'utf8')).toBe('original');
    expect(readdirSync(external)).toEqual(['output.zip']);
  });
  it('refuses project yaml, Atlas and managed-asset self overwrite from a save choice', async () => {
    for (const file of [
      path.join(project, 'project.yaml'),
      path.join(project, 'maps', 'atlas.json'),
      assetFile,
    ]) {
      const before = readFileSync(file);
      dialogs.save.mockResolvedValue({ canceled: false, filePath: file });
      expect(
        (await saveAtlasArchive(window, capture, async () => workspace, decodeFixture)).status,
      ).toBe('rejected');
      expect(readFileSync(file)).toEqual(before);
    }
  });
  it('refuses source changes during save dialog before creating a destination', async () => {
    const file = path.join(external, 'stale.zip');
    dialogs.save.mockImplementation(async () => {
      writeFileSync(assetFile, Buffer.alloc(png.length));
      return { canceled: false, filePath: file };
    });
    expect(
      (await saveAtlasArchive(window, capture, async () => workspace, decodeFixture)).status,
    ).toBe('rejected');
    expect(existsSync(file)).toBe(false);
    writeFileSync(assetFile, png);
    dialogs.save.mockImplementation(async () => {
      active = false;
      return { canceled: false, filePath: file };
    });
    expect(
      (await saveAtlasArchive(window, capture, async () => workspace, decodeFixture)).status,
    ).toBe('rejected');
    expect(existsSync(file)).toBe(false);
  });
});
