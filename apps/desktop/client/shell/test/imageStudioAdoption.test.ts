/** W1/W2 behavioral integration: real upstream draft objects, local stage recovery,
 * persistent identity/usage CAS, and project lifetime refusal. No provider calls. */
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import {
  applyStudioCommand,
  bindStudioMedia,
  importStudioMedia,
  loadStudioState,
  persistStudioState,
  type StudioStorePorts,
  StudioError,
} from '@closure/media-research/imageStudio/store';
import { WorkbenchConnection } from '@closure/novelai-core/workbenchConnection';
import type { CommandSession, CommandResult, CommandOutput } from '@closure/novelai-core/commands';

// A real 1x1 RGBA PNG; verify the compressed pixel stream rather than relying on
// a header-only or nondecodable synthetic fixture.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
function setup() {
  const root = mkdtempSync(
    path.join(process.env.IMAGE_HOST_TEST_ROOT || require('node:os').tmpdir(), 'studio-'),
  );
  let raw: string | null = null,
    current = true,
    indexFails = false,
    notifyFails = false,
    writeFails = false;
  let saves = 0,
    indexes = 0,
    notifications = 0;
  const indexed = new Set<string>();
  const ports: StudioStorePorts = {
    novelId: 'novel-a',
    registryId: '00001',
    assertCurrent() {
      if (!current) throw new StudioError('unavailable', 'project replaced');
    },
    readState: () => raw,
    writeState(content, expected) {
      expect(raw).toBe(expected);
      writeFileSync(path.join(root, 'state.json'), content);
      raw = content;
    },
    decodeImage(bytes) {
      expect(Buffer.from(bytes).subarray(0, 8)).toEqual(png.subarray(0, 8));
      let offset = 8;
      const data: Buffer[] = [];
      while (offset < bytes.length) {
        const buffer = Buffer.from(bytes),
          length = buffer.readUInt32BE(offset),
          name = buffer.toString('ascii', offset + 4, offset + 8);
        if (name === 'IDAT') data.push(buffer.subarray(offset + 8, offset + 8 + length));
        offset += length + 12;
      }
      expect(inflateSync(Buffer.concat(data))).toHaveLength(5);
      return { mimeType: 'image/png', width: 1, height: 1 };
    },
    saveImage(asset, bytes) {
      if (writeFails) throw new Error('image write refused');
      const file = path.join(root, path.basename(asset.relativePath));
      if (!existsSync(file)) {
        writeFileSync(file, bytes, { flag: 'wx' });
        saves++;
      }
      expect(createHash('sha256').update(readFileSync(file)).digest('hex')).toBe(asset.sha256);
    },
    indexImage(asset) {
      if (indexFails) throw new Error('index refused');
      if (!indexed.has(asset.assetId)) {
        indexed.add(asset.assetId);
        indexes++;
      }
    },
    assertUseTarget(target) {
      if (target.kind !== 'project-cover' || target.subjectId !== 'novel-a')
        throw new StudioError('not_found', 'subject missing');
    },
    notify() {
      if (notifyFails) throw new Error('notification refused');
      notifications++;
    },
  };
  return {
    root,
    ports,
    setWriteFailure(value: boolean) {
      writeFails = value;
    },
    setIndexFailure(value: boolean) {
      indexFails = value;
    },
    setNotifyFailure(value: boolean) {
      notifyFails = value;
    },
    invalidate() {
      current = false;
    },
    counts: () => ({ saves, indexes, notifications }),
    raw: () => raw,
  };
}
function command(fixture: ReturnType<typeof setup>, name: string, input: unknown) {
  const { state, raw } = loadStudioState(fixture.ports);
  const result = applyStudioCommand(state, name, input);
  if (result.changed) {
    state.revision++;
    persistStudioState(fixture.ports, state, raw);
  }
  return { result, state };
}
describe('current Studio host adoption', () => {
  it('refuses tab101 and invalid session identities before replacement while tab100 remains loadable', () => {
    const f = setup();
    for (let i = 0; i < 100; i++) command(f, 'workbench.new', { name: 'work-' + i });
    const before = readFileSync(path.join(f.root, 'state.json'), 'utf8');
    expect(() => command(f, 'workbench.new', { name: 'overflow' })).toThrow(
      'invalid upstream session',
    );
    expect(readFileSync(path.join(f.root, 'state.json'), 'utf8')).toBe(before);
    expect(loadStudioState(f.ports).state.workbench.tabs).toHaveLength(100);
    for (const fault of ['duplicate', 'active']) {
      const state = structuredClone(loadStudioState(f.ports).state);
      if (fault === 'duplicate') state.workbench.tabs[1].id = state.workbench.tabs[0].id;
      else state.workbench.activeTabId = 'missing';
      expect(() => persistStudioState(f.ports, state, before)).toThrow();
      expect(readFileSync(path.join(f.root, 'state.json'), 'utf8')).toBe(before);
    }
  });
  it('commits the real upstream draft through WorkbenchConnection and reopens without a second prompt', async () => {
    const f = setup();
    const created = command(f, 'workbench.new', { name: 'Work' });
    let visible: CommandSession = created.state.workbench;
    const connection = new WorkbenchConnection(
      async (name, input) => {
        try {
          return { ok: true, data: command(f, name, input).result.data } as CommandResult<
            CommandOutput<typeof name>
          >;
        } catch (error) {
          return { ok: false, error: { code: 'conflict', message: String(error) } };
        }
      },
      (session) => {
        visible = session;
      },
      (message) => {
        throw new Error(message);
      },
    );
    connection.hydrate(created.state.workbench);
    const next = structuredClone(visible);
    next.tabs[0].project!.prompt_structure.base_prompt_raw = '1.2::red hair::, portrait';
    next.tabs[0].project!.prompt_structure.base_undesired_raw = 'blur';
    connection.update(next);
    await connection.flush();
    connection.dispose();
    const reopened = loadStudioState(f.ports).state;
    expect(reopened.workbench.tabs[0].project!.metadata.prompt_raw).toContain('red hair');
    expect(reopened).not.toHaveProperty('prompt');
    expect(reopened.workbench.tabs[0].id).toBe(created.state.workbench.tabs[0].id);
  });
  it('refuses a stale draft base and retains the newer authoritative session', () => {
    const f = setup(),
      a = command(f, 'workbench.new', {}),
      base = structuredClone(a.state.workbench);
    command(f, 'workbench.new', { name: 'Other work' });
    expect(() => command(f, 'workbench.commit', { base, next: base })).toThrow('edit base changed');
    expect(loadStudioState(f.ports).state.workbench.tabs).toHaveLength(2);
  });
  it('retains work/version identity and branches when saving from an older version', () => {
    const f = setup(),
      created = command(f, 'workbench.new', {}),
      tabId = created.state.workbench.activeTabId;
    command(f, 'work.save', { tabId });
    const first = loadStudioState(f.ports).state.versions[0];
    command(f, 'work.save', { tabId });
    command(f, 'version.open', { tabId, versionId: first.id });
    command(f, 'work.save', { tabId });
    const reopened = loadStudioState(f.ports).state;
    expect(reopened.versions).toHaveLength(3);
    expect(reopened.versions[2].parentId).toBe(first.id);
    expect(reopened.versions[2].branchId).not.toBe(reopened.versions[1].branchId);
    expect(new Set(reopened.versions.map((v) => v.workId)).size).toBe(1);
  });
  it('decodes and imports a real PNG with stable media identity and original provenance on reopen', () => {
    const f = setup(),
      state = importStudioMedia(f.ports, png, 'fixture.png');
    const again = importStudioMedia(f.ports, png, 'renamed.png');
    expect(again.media[0].assetId).toBe(state.media[0].assetId);
    expect(again.media[0].provenance.sourceName).toBe('fixture.png');
    expect(again.media[0].sha256).toBe(createHash('sha256').update(png).digest('hex'));
    expect(again.media[0].relativePath).toMatch(/^assets\/images\/studio-[a-f0-9]{64}\.png$/);
    expect(f.counts()).toEqual({ saves: 1, indexes: 1, notifications: 1 });
    expect(loadStudioState(f.ports).state.media).toEqual(again.media);
  });
  it('retains received identity across image-write failure and repairs only that local stage', () => {
    const f = setup();
    f.setWriteFailure(true);
    expect(() => importStudioMedia(f.ports, png, 'fixture.png')).toThrow('image write refused');
    const failed = JSON.parse(readFileSync(path.join(f.root, 'state.json'), 'utf8')).media[0];
    expect(failed.stage).toBe('received');
    expect(failed.error).toBe('image write refused');
    expect(f.counts()).toEqual({ saves: 0, indexes: 0, notifications: 0 });
    f.setWriteFailure(false);
    const recovered = importStudioMedia(f.ports, png, 'fixture.png');
    expect(recovered.media[0].assetId).toBe(failed.assetId);
    expect(f.counts()).toEqual({ saves: 1, indexes: 1, notifications: 1 });
  });
  it('persists explicit draft parameters and known references without inventing historical values or sending', () => {
    const f = setup(),
      media = importStudioMedia(f.ports, png, 'reference.png').media[0];
    const opened = command(f, 'workbench.open', { libraryId: media.assetId }),
      tabId = opened.state.workbench.activeTabId;
    expect(opened.state.workbench.tabs[0].project!.params).toBeUndefined();
    expect(() => command(f, 'params.set', { tabId, patch: { scale: 3 } })).toThrow('explicitly');
    command(f, 'params.set', { tabId, patch: { model: 'nai-diffusion-4-5-full' } });
    command(f, 'reference.add-precise', { tabId, imageId: media.assetId });
    expect(() => command(f, 'reference.add-vibe', { tabId, imageId: media.assetId })).toThrow(
      'incompatible',
    );
    expect(() =>
      command(f, 'params.set', { tabId, patch: { model: 'nai-diffusion-4-full' } }),
    ).toThrow('does not support');
    const refs = loadStudioState(f.ports).state.workbench.tabs[0].project!.references!;
    command(f, 'reference.set', { tabId, id: refs.precise[0].id, strength: 0.4, fidelity: 0.8 });
    command(f, 'work.save', { tabId });
    const persisted = JSON.parse(readFileSync(path.join(f.root, 'state.json'), 'utf8'));
    expect(persisted.versions[0].project.references.precise[0]).toMatchObject({
      strength: 0.4,
      fidelity: 0.8,
    });
    expect(persisted.versions[0].project.params.model).toBe('nai-diffusion-4-5-full');
    expect(() => command(f, 'generate.start', { tabId })).toThrow('not supported');
  });
  it('recovers a failed index without rewriting or duplicating the received image', () => {
    const f = setup();
    f.setIndexFailure(true);
    expect(() => importStudioMedia(f.ports, png, 'fixture.png')).toThrow('index refused');
    const failed = loadStudioState(f.ports).state.media[0];
    expect(failed.stage).toBe('imported');
    expect(failed.error).toBe('index refused');
    f.setIndexFailure(false);
    const state = importStudioMedia(f.ports, png, 'fixture.png');
    expect(state.media[0].assetId).toBe(failed.assetId);
    expect(f.counts()).toEqual({ saves: 1, indexes: 1, notifications: 1 });
  });
  it('recovers only notification after indexing succeeded', () => {
    const f = setup();
    f.setNotifyFailure(true);
    expect(() => importStudioMedia(f.ports, png, 'fixture.png')).toThrow('notification refused');
    expect(loadStudioState(f.ports).state.media[0].stage).toBe('indexed');
    f.setNotifyFailure(false);
    importStudioMedia(f.ports, png, 'fixture.png');
    expect(f.counts()).toEqual({ saves: 1, indexes: 1, notifications: 1 });
  });
  it('rejects a cross-project or stale usage CAS while keeping managed media readable', () => {
    const f = setup(),
      state = importStudioMedia(f.ports, png, 'fixture.png');
    const binding = {
      closureProjectId: 'novel-a',
      hostSessionId: 'session',
      documentId: 'document',
    };
    const assetId = state.media[0].assetId,
      target = { kind: 'project-cover', subjectId: 'novel-a', slot: 'cover' } as const;
    expect(() => bindStudioMedia(f.ports, binding, assetId, target, state.revision - 1)).toThrow(
      'use changed',
    );
    expect(() =>
      bindStudioMedia(
        f.ports,
        { ...binding, closureProjectId: 'novel-b' },
        assetId,
        target,
        state.revision,
      ),
    ).toThrow('use changed');
    const bound = bindStudioMedia(f.ports, binding, assetId, target, state.revision);
    expect(bound.uses).toHaveLength(1);
    expect(bindStudioMedia(f.ports, binding, assetId, target, bound.revision).uses).toHaveLength(1);
    expect(loadStudioState(f.ports).state.media[0].assetId).toBe(assetId);
  });
  it('refuses stale native ownership before any local media effect', () => {
    const f = setup();
    f.invalidate();
    expect(() => importStudioMedia(f.ports, png, 'fixture.png')).toThrow('project replaced');
    expect(f.counts()).toEqual({ saves: 0, indexes: 0, notifications: 0 });
  });
  it('does not alter old generation files and never routes an unknown or retry generation command', () => {
    const f = setup(),
      old = path.join(f.root, 'temp/images/generation');
    mkdirSync(old, { recursive: true });
    writeFileSync(path.join(old, 'old.png'), png);
    importStudioMedia(f.ports, png, 'fixture.png');
    for (const name of ['generate.start', 'generate.retry', 'arbitrary-ipc', 'account.save']) {
      expect(() => command(f, name, {})).toThrow('not supported');
    }
    expect(readFileSync(path.join(old, 'old.png'))).toEqual(png);
  });
  it('rejects corrupt/mismatched state instead of resetting or inventing a workbench', () => {
    const f = setup();
    f.ports.writeState('{"format":1,"novelId":"other"}', null);
    expect(() => loadStudioState(f.ports)).toThrow('identity changed');
    expect(f.raw()).toBe('{"format":1,"novelId":"other"}');
  });
});
