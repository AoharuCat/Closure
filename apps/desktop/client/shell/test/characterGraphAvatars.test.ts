// Consumer-only tests: real bounded managed-file reads and readonly Studio metadata, not native context issuance or an installed usage capability.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import type {
  GraphNode,
  GraphNodeAvatar,
} from '@closure/shared-contracts/contracts/character-graph';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  getVerifiedImageAssetCacheStats,
  invalidateVerifiedImageAssetCache,
  resetVerifiedImageAssetCacheStats,
} from '@closure/shell-core/core/verifiedImageAssetCache';
import * as imageAssetSource from '../main/fs/imageAssetSource';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
import { loadStudioState, STUDIO_STATE_RELATIVE } from '@closure/media-research/imageStudio/store';
import {
  readCharacterGraphAvatars,
  type CharacterGraphAvatarSource,
  type CharacterGraphAvatarStudio,
} from '../main/characterGraph/avatars';

const pixels = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);
const hash = createHash('sha256').update(pixels).digest('hex');
const relativePath = `assets/images/studio-${hash}.png`;
let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'graph-avatar-'));
  allowPath(root);
});
afterEach(() => {
  vi.restoreAllMocks();
  invalidateVerifiedImageAssetCache();
  resetVerifiedImageAssetCacheStats();
  revokePath(root);
  if (!path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep))
    throw new Error('fixture cleanup outside private temp');
  rmSync(root, { recursive: true, force: true });
});
function meter(signal = new AbortController().signal) {
  let reads = 0;
  return {
    signal,
    read<T>(operation: () => T): T {
      reads++;
      return operation();
    },
    get reads() {
      return reads;
    },
  };
}
function fixture() {
  let current = true;
  const studio: CharacterGraphAvatarStudio = {
    novelId: 'native-work-a',
    registryId: '12345',
    decodeImage: vi.fn(() => ({ mimeType: 'image/png' as const, width: 1, height: 1 })),
    assertCurrent() {
      if (!current) throw new Error('captured-project-closed');
    },
    readState: vi.fn(
      () =>
        readNativeConsumedFile(path.join(root, STUDIO_STATE_RELATIVE), root).bytes?.toString(
          'utf8',
        ) ?? null,
    ),
  };
  const state = loadStudioState({ ...studio, readState: () => null }).state;
  state.media.push({
    assetId: 'asset-a',
    version: 4,
    novelId: studio.novelId,
    registryId: studio.registryId,
    relativePath,
    sha256: hash,
    mimeType: 'image/png',
    width: 1,
    height: 1,
    provenance: {
      kind: 'import',
      sourceName: 'fixture.png',
      receivedAt: '2026-11-03T00:00:00.000Z',
      upstreamVersionId: null,
    },
    stage: 'bound',
    error: null,
  });
  state.uses.push({
    target: { kind: 'character-avatar', subjectId: 'card-a', slot: 'avatar' },
    assetId: 'asset-a',
    revision: 6,
  });
  const save = () => writeFileSync(path.join(root, STUDIO_STATE_RELATIVE), JSON.stringify(state));
  mkdirSync(path.dirname(path.join(root, STUDIO_STATE_RELATIVE)), { recursive: true });
  mkdirSync(path.dirname(path.join(root, relativePath)), { recursive: true });
  save();
  writeFileSync(path.join(root, relativePath), pixels);
  const source: CharacterGraphAvatarSource = {
    context: {
      projectId: studio.registryId,
      mode: 'authored',
      horizonRef: 'h',
      storyTimeRef: 't',
      povRef: 'pov',
      sourceRevision: 'native-source',
      projectionRevision: 'native-projection',
      semanticRevision: 4,
    },
    projectPath: root,
    workId: studio.novelId,
    cards: [{ id: 'card-a', type: 'character' }],
  };
  const node: GraphNode = {
    id: 'graph-node-different-from-card',
    assetCardId: 'card-a',
    label: 'Unrelated display name',
    type: 'character',
    aliases: [],
    status: 'available',
    locked: false,
    qualificationKey: 'native-key',
  };
  return {
    studio,
    state,
    source,
    node,
    save,
    close() {
      current = false;
    },
  };
}

describe('readonly qualified graph avatar helper', () => {
  it('consumes the exact current use and managed FD hash while preserving semantic identity', () => {
    const f = fixture(),
      work = meter(),
      before = readFileSync(path.join(root, STUDIO_STATE_RELATIVE));
    const imageReadSpy = vi.spyOn(imageAssetSource, 'readImageAssetFile');
    const result = readCharacterGraphAvatars(f.source, [f.node], f.studio, work);
    const expected: GraphNodeAvatar = {
      assetId: 'asset-a',
      version: 4,
      useRevision: 6,
      relativePath,
      sha256: hash,
    };
    expect(result.nodes[0]).toStrictEqual({ ...f.node, avatar: expected });
    expect(result.diagnostics).toStrictEqual([]);
    expect(f.node.avatar).toBeUndefined();
    expect(readFileSync(path.join(root, STUDIO_STATE_RELATIVE))).toEqual(before);
    expect(imageReadSpy).not.toHaveBeenCalled();
    expect(work.reads).toBe(3);
    result.assertCurrent();
    expect(work.reads).toBe(4);
    expect(f.studio.decodeImage).toHaveBeenCalledTimes(1);
    expect(f.studio.decodeImage).toHaveBeenCalledWith(pixels);

    // Steady-state aged avatar skips repeat sync pixel decode while re-verifying file stat.
    const past = new Date(Date.now() - 5_000);
    utimesSync(path.join(root, relativePath), past, past);
    resetVerifiedImageAssetCacheStats();
    const warm1 = readCharacterGraphAvatars(f.source, [f.node], f.studio, meter());
    expect(warm1.nodes[0]?.avatar).toStrictEqual(expected);
    expect(f.studio.decodeImage).toHaveBeenCalledTimes(2);
    const warm2 = readCharacterGraphAvatars(f.source, [f.node], f.studio, meter());
    expect(warm2.nodes[0]?.avatar).toStrictEqual(expected);
    expect(f.studio.decodeImage).toHaveBeenCalledTimes(2);
    expect(getVerifiedImageAssetCacheStats()).toEqual({ hits: 1, misses: 1 });

    // Tampering image bytes immediately invalidates cache Fail-Closed.
    writeFileSync(path.join(root, relativePath), Buffer.from('tampered bytes'));
    const tampered = readCharacterGraphAvatars(f.source, [f.node], f.studio, meter());
    expect(tampered.nodes[0]?.avatar).toBeUndefined();
    expect(tampered.diagnostics[0]?.code).toBe('avatar-media-changed');
  });

  it('does no current Studio access in history or belief and strips any supplied current avatar', () => {
    const f = fixture(),
      readState = vi.fn(() => {
        throw new Error('must-not-read-current-media');
      });
    const studio: CharacterGraphAvatarStudio = {
      novelId: f.studio.novelId,
      registryId: f.studio.registryId,
      decodeImage() {
        throw new Error('must-not-decode-current-media');
      },
      assertCurrent() {
        throw new Error('must-not-open-current-studio');
      },
      readState,
    };
    const avatar: GraphNodeAvatar = {
      assetId: 'asset-a',
      version: 4,
      useRevision: 6,
      relativePath,
      sha256: hash,
    };
    for (const mode of ['history', 'belief'] as const) {
      const work = meter(),
        result = readCharacterGraphAvatars(
          { ...f.source, context: { ...f.source.context, mode } },
          [{ ...f.node, avatar }],
          studio,
          work,
        );
      expect(result.nodes).toStrictEqual([f.node]);
      expect(result.diagnostics).toStrictEqual([]);
      result.assertCurrent();
      expect(work.reads).toBe(0);
    }
    expect(readState).not.toHaveBeenCalled();
  });

  it('keeps missing uses as text without changing Studio state or substituting another asset', () => {
    const f = fixture();
    f.state.uses = [];
    f.save();
    const before = readFileSync(path.join(root, STUDIO_STATE_RELATIVE)),
      work = meter();
    const result = readCharacterGraphAvatars(f.source, [f.node], f.studio, work);
    expect(result.nodes).toStrictEqual([f.node]);
    expect(work.reads).toBe(2);
    expect(readFileSync(path.join(root, STUDIO_STATE_RELATIVE))).toEqual(before);
  });

  it('refuses foreign native work or registration before reading state', () => {
    const f = fixture();
    for (const patch of [
      { workId: 'another-work' },
      { context: { ...f.source.context, projectId: '54321' } },
    ]) {
      const work = meter();
      expect(() =>
        readCharacterGraphAvatars({ ...f.source, ...patch }, [f.node], f.studio, work),
      ).toThrow('work identity differs');
      expect(work.reads).toBe(0);
    }
  });

  it('matches actual character card IDs and the exact avatar slot without using labels or cover uses', () => {
    const f = fixture();
    f.state.uses = [
      {
        target: { kind: 'project-cover', subjectId: 'card-a', slot: 'cover' },
        assetId: 'asset-a',
        revision: 1,
      },
      {
        target: { kind: 'character-avatar', subjectId: f.node.label, slot: 'avatar' },
        assetId: 'asset-a',
        revision: 2,
      },
    ];
    f.save();
    expect(readCharacterGraphAvatars(f.source, [f.node], f.studio, meter()).nodes).toStrictEqual([
      f.node,
    ]);
    f.source.cards = [{ id: 'card-a', type: 'location' }];
    const work = meter();
    expect(readCharacterGraphAvatars(f.source, [f.node], f.studio, work).nodes).toStrictEqual([
      f.node,
    ]);
    expect(work.reads).toBe(0);
  });

  it('keeps absent or changed managed bytes as text with an honest media diagnostic', () => {
    const f = fixture();
    unlinkSync(path.join(root, relativePath));
    const missing = readCharacterGraphAvatars(f.source, [f.node], f.studio, meter());
    expect(missing.nodes).toStrictEqual([f.node]);
    expect(missing.diagnostics[0].code).toBe('avatar-media-unavailable');
    writeFileSync(path.join(root, relativePath), Buffer.from('changed source bytes'));
    const changed = readCharacterGraphAvatars(f.source, [f.node], f.studio, meter());
    expect(changed.nodes).toStrictEqual([f.node]);
    expect(changed.diagnostics[0].code).toBe('avatar-media-changed');
  });

  it('refuses ambiguous uses and unqualified media instead of guessing a latest version or path', () => {
    const f = fixture(),
      original = structuredClone(f.state);
    const variants = [
      () => f.state.uses.push(structuredClone(f.state.uses[0])),
      () => f.state.media.push({ ...f.state.media[0], version: 5 }),
      () => {
        f.state.media[0].registryId = '54321';
      },
      () => {
        f.state.media[0].relativePath = '../unmanaged.png';
      },
      () => {
        f.state.media[0].stage = 'received';
      },
      () => {
        f.state.media[0].error = 'import did not finish';
      },
    ];
    for (const change of variants) {
      Object.assign(f.state, structuredClone(original));
      change();
      f.save();
      const work = meter(),
        result = readCharacterGraphAvatars(f.source, [f.node], f.studio, work);
      expect(result.nodes).toStrictEqual([f.node]);
      expect(result.diagnostics[0].code).toBe('avatar-use-unavailable');
      expect(work.reads).toBe(2);
    }
  });

  it('rechecks the original use bytes and actual captured owner at final delivery', () => {
    const f = fixture(),
      result = readCharacterGraphAvatars(f.source, [f.node], f.studio, meter());
    f.state.uses[0].revision++;
    f.save();
    expect(() => result.assertCurrent()).toThrow('avatar use source changed');
    f.close();
    expect(() => result.assertCurrent()).toThrow('captured-project-closed');
  });

  it('keeps corrupt optional Studio state as text while preserving unexpected owner failures', () => {
    const f = fixture();
    writeFileSync(path.join(root, STUDIO_STATE_RELATIVE), '{broken json');
    const result = readCharacterGraphAvatars(f.source, [f.node], f.studio, meter());
    expect(result.nodes).toStrictEqual([f.node]);
    expect(result.diagnostics[0].code).toBe('avatar-state-unavailable');
    f.close();
    expect(() => readCharacterGraphAvatars(f.source, [f.node], f.studio, meter())).toThrow(
      'captured-project-closed',
    );
  });

  it('propagates cancellation and the existing work budget instead of disguising them as missing media', () => {
    const f = fixture(),
      abort = new AbortController();
    abort.abort(new Error('cancelled-original-read'));
    const work = meter(abort.signal);
    expect(() => readCharacterGraphAvatars(f.source, [f.node], f.studio, work)).toThrow(
      'cancelled-original-read',
    );
    expect(work.reads).toBe(0);
    const bounded = {
      signal: new AbortController().signal,
      read<T>(_operation: () => T): T {
        throw new Error('character-graph-work-budget');
      },
    };
    expect(() => readCharacterGraphAvatars(f.source, [f.node], f.studio, bounded)).toThrow(
      'character-graph-work-budget',
    );
  });
});
