import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { BrowserWindow } from 'electron';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyAtlas, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import { saveAtlasPng, type AtlasPngExportImage } from '@closure/creative-domains/atlas/fileIo';
import {
  ATLAS_IMAGE_LIMITS,
  type AtlasFileCapture,
  type AtlasImageDecoder,
} from '@closure/creative-domains/atlas/managedAssets';

const fixtures = vi.hoisted(() => ({
  saveDialog: vi.fn(),
  renameTo: undefined as string | undefined,
  afterRename: undefined as (() => void) | undefined,
}));
vi.mock('electron', () => ({
  dialog: { showSaveDialog: fixtures.saveDialog },
  nativeImage: { createFromBuffer: vi.fn() },
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    renameSync(from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) {
      // Explicit single EIO fixture; temp write/fsync/close and cleanup remain real.
      if (String(to) === fixtures.renameTo)
        throw Object.assign(new Error('fixture-rename-io-error'), { code: 'EIO' });
      fs.renameSync(from, to);
      fixtures.afterRename?.();
    },
  };
});

// Decode and dialog CHOICE are external fixtures, not Electron/GUI decode proof.
// The admitted unit config omits stock DB setup; this file boundary opens no DB.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1EAAAAASUVORK5CYII=',
  'base64',
);
const decodeFixture: AtlasImageDecoder = (bytes) => {
  if (!Buffer.from(bytes).equals(png)) throw new Error('decode-fixture-rejected');
  return { mediaType: 'image/png', width: 1, height: 1 };
};
const root = mkdtempSync(path.join(tmpdir(), 'atlas-png-export-'));
const project = path.join(root, 'work');
const external = path.join(root, 'external');
const target = path.join(external, 'map.png');
let active = true;
let destroyed = false;
let capture: AtlasFileCapture;
let workspace: AtlasWorkspace;
let image: AtlasPngExportImage;
let readWorkspace: ReturnType<typeof vi.fn<() => Promise<AtlasWorkspace>>>;
const window = {
  isDestroyed: () => destroyed,
  webContents: { isDestroyed: () => destroyed },
} as unknown as BrowserWindow;

beforeEach(() => {
  rmSync(project, { recursive: true, force: true });
  rmSync(external, { recursive: true, force: true });
  mkdirSync(path.join(project, 'maps', 'assets'), { recursive: true });
  mkdirSync(external);
  allowPath(project);
  active = true;
  destroyed = false;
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
  workspace.domains.plane = {
    domainId: 'plane',
    version: 1,
    title: 'World',
    geometryKind: 'plane',
    dimension: 2,
    capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
    ruleRefs: [],
  };
  workspace.maps.map1 = {
    mapId: 'map1',
    version: 1,
    title: 'Map',
    domainId: 'plane',
    viewKind: 'region',
    submapLinks: [],
  };
  image = { mapId: 'map1', revision: 7, bytes: Buffer.from(png) };
  readWorkspace = vi.fn(async () => structuredClone(workspace));
  writeFileSync(path.join(project, 'project.yaml'), 'id: novel-a\n');
  writeFileSync(path.join(project, 'maps', 'atlas.json'), 'original-native-atlas');
  writeFileSync(path.join(project, 'maps', 'assets', 'base.png'), png);
  fixtures.saveDialog.mockReset();
  fixtures.renameTo = undefined;
  fixtures.afterRename = undefined;
  fixtures.saveDialog.mockResolvedValue({ canceled: false, filePath: target });
});
afterAll(() => {
  revokePath(project);
  rmSync(root, { recursive: true, force: true });
});

describe('Atlas Main PNG export', () => {
  it('saves actual PNG bytes atomically after native map revision checks', async () => {
    writeFileSync(target, 'old-export');
    const result = await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture);
    expect(result).toEqual({ status: 'saved', revision: 7, byteSize: png.length });
    expect(readFileSync(target)).toEqual(png);
    expect(readWorkspace).toHaveBeenCalledTimes(3);
    expect(fixtures.saveDialog).toHaveBeenCalledWith(window, {
      defaultPath: 'atlas.png',
      filters: [{ name: 'PNG', extensions: ['png'] }],
      properties: ['showOverwriteConfirmation'],
    });
    expect(readdirSync(external)).toEqual(['map.png']);
    expect(result).not.toHaveProperty('filePath');
    expect(readFileSync(path.join(project, 'maps', 'atlas.json'), 'utf8')).toBe(
      'original-native-atlas',
    );
  });
  it('cancels the Main save choice without changing an existing destination', async () => {
    writeFileSync(target, 'old-export');
    fixtures.saveDialog.mockResolvedValue({ canceled: true, filePath: target });
    expect(await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture)).toEqual({
      status: 'cancelled',
    });
    expect(readFileSync(target, 'utf8')).toBe('old-export');
    expect(readdirSync(external)).toEqual(['map.png']);
  });
  it('refuses non-PNG content and decoder MIME disagreement before a save choice', async () => {
    // Header-only JPEG fixture is sufficient for format refusal; no JPEG decode proof.
    const jpegHeader = Uint8Array.from([
      255, 216, 255, 192, 0, 11, 8, 0, 1, 0, 1, 1, 1, 17, 0, 255, 217,
    ]);
    expect(
      (
        await saveAtlasPng(window, capture, readWorkspace, { ...image, bytes: jpegHeader }, () => ({
          mediaType: 'image/jpeg',
          width: 1,
          height: 1,
        }))
      ).status,
    ).toBe('rejected');
    expect(
      (
        await saveAtlasPng(window, capture, readWorkspace, image, () => ({
          mediaType: 'image/jpeg',
          width: 1,
          height: 1,
        }))
      ).status,
    ).toBe('rejected');
    expect(
      (
        await saveAtlasPng(
          window,
          capture,
          readWorkspace,
          { ...image, bytes: Buffer.from('not-image') },
          decodeFixture,
        )
      ).status,
    ).toBe('rejected');
    expect(fixtures.saveDialog).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });
  it('refuses empty oversized and excessive-dimension pixels before decoding', async () => {
    const decode = vi.fn(decodeFixture);
    const giant = Buffer.from(png);
    giant.writeUInt32BE(50_000, 16);
    for (const bytes of [new Uint8Array(), new Uint8Array(ATLAS_IMAGE_LIMITS.bytes + 1), giant]) {
      expect(
        (await saveAtlasPng(window, capture, readWorkspace, { ...image, bytes }, decode)).status,
      ).toBe('rejected');
    }
    expect(decode).not.toHaveBeenCalled();
    expect(fixtures.saveDialog).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });
  it('refuses foreign projects missing maps and stale revisions at native read', async () => {
    const original = structuredClone(workspace);
    for (const change of [
      () => {
        workspace.projectId = 'registry-b';
      },
      () => {
        workspace.maps = {};
      },
      () => {
        workspace.revision++;
      },
    ]) {
      workspace = structuredClone(original);
      change();
      expect(
        (await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture)).status,
      ).toBe('rejected');
    }
    expect(fixtures.saveDialog).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(false);
  });
  it('rechecks actual native project map and revision after the dialog before writing', async () => {
    const original = structuredClone(workspace);
    for (const change of [
      () => {
        workspace.projectId = 'registry-b';
      },
      () => {
        workspace.maps = {};
      },
      () => {
        workspace.revision++;
      },
    ]) {
      workspace = structuredClone(original);
      fixtures.saveDialog.mockImplementation(async () => {
        change();
        return { canceled: false, filePath: target };
      });
      expect(
        (await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture)).status,
      ).toBe('rejected');
      expect(existsSync(target)).toBe(false);
    }
  });
  it('preserves captured source cancellation and window guards across awaits', async () => {
    expect(
      (
        await saveAtlasPng(window, capture, readWorkspace, image, async (bytes) => {
          const decoded = decodeFixture(bytes);
          active = false;
          return decoded;
        })
      ).status,
    ).toBe('rejected');
    expect(existsSync(target)).toBe(false);
    active = true;
    const abort = new AbortController();
    fixtures.saveDialog.mockImplementation(async () => {
      abort.abort();
      return { canceled: false, filePath: target };
    });
    expect(
      await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture, abort.signal),
    ).toEqual({ status: 'cancelled' });
    fixtures.saveDialog.mockImplementation(async () => {
      destroyed = true;
      return { canceled: false, filePath: target };
    });
    expect((await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture)).status).toBe(
      'rejected',
    );
    expect(existsSync(target)).toBe(false);
  });
  it('refuses project yaml Atlas and managed-asset overwrite from a Main choice', async () => {
    for (const file of [
      path.join(project, 'project.yaml'),
      path.join(project, 'maps', 'atlas.json'),
      path.join(project, 'maps', 'assets', 'base.png'),
    ]) {
      const original = readFileSync(file);
      fixtures.saveDialog.mockResolvedValue({ canceled: false, filePath: file });
      expect(
        (await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture)).status,
      ).toBe('rejected');
      expect(readFileSync(file)).toEqual(original);
    }
  });
  it('preserves old destination and removes real staging after injected rename EIO', async () => {
    writeFileSync(target, 'old-export');
    fixtures.renameTo = target;
    const result = await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture);
    expect(result.status).toBe('rejected');
    expect(result).not.toHaveProperty('writeCompleted');
    expect(readFileSync(target, 'utf8')).toBe('old-export');
    expect(readdirSync(external)).toEqual(['map.png']);
  });
  it('reports completed write truthfully if final source or native revision becomes stale', async () => {
    fixtures.afterRename = () => {
      active = false;
    };
    const revoked = await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture);
    expect(revoked).toMatchObject({ status: 'rejected', writeCompleted: true });
    expect(readFileSync(target)).toEqual(png);
    active = true;
    fixtures.afterRename = () => {
      workspace.revision++;
    };
    const stale = await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture);
    expect(stale).toMatchObject({ status: 'rejected', writeCompleted: true });
    expect(readFileSync(target)).toEqual(png);
    expect(readdirSync(external)).toEqual(['map.png']);
  });
  it('copies renderer pixels before awaits without treating them as native authority', async () => {
    fixtures.saveDialog.mockImplementation(async () => {
      image.bytes.fill(0);
      image.mapId = 'other';
      image.revision = 99;
      return { canceled: false, filePath: target };
    });
    expect(await saveAtlasPng(window, capture, readWorkspace, image, decodeFixture)).toEqual({
      status: 'saved',
      revision: 7,
      byteSize: png.length,
    });
    expect(readFileSync(target)).toEqual(png);
    expect(workspace.revision).toBe(7);
    expect(Object.keys(workspace.maps)).toEqual(['map1']);
  });
});
