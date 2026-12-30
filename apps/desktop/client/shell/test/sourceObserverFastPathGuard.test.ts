import fs, { mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EMBEDDING_POLICY } from '@closure/pi-runtime-host/model/localEmbedding/recipe';
import {
  DEFAULT_ONNX_INTRA_OP_THREADS,
  RUNTIME_SESSION_OPTIONS,
} from '@closure/pi-runtime-host/model/localEmbedding/transformersBackend';
import { verifyProjectYamlStatForCache } from '../main/fs/sourceObserver';
import { rmBestEffort } from './rmBestEffort';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmBestEffort(dir);
});

function createShardedProject(): {
  projectDir: string;
  outsideDir: string;
  canonDir: string;
  projectYaml: string;
  cardsShard: string;
} {
  const base = mkdtempSync(path.join(os.tmpdir(), 'closure-observer-fastpath-'));
  tempDirs.push(base);
  const projectDir = path.join(base, 'project');
  const outsideDir = path.join(base, 'outside');
  const canonDir = path.join(projectDir, 'canon');
  mkdirSync(canonDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const projectYaml = path.join(projectDir, 'project.yaml');
  writeFileSync(projectYaml, 'canon_layout_version: 2\nmeta:\n  id: work-fast\n', 'utf8');
  for (const shard of ['outline', 'scenes', 'cards', 'promises']) {
    writeFileSync(path.join(canonDir, `${shard}.yaml`), `${shard}: []\n`, 'utf8');
  }
  return {
    projectDir,
    outsideDir,
    canonDir,
    projectYaml,
    cardsShard: path.join(canonDir, 'cards.yaml'),
  };
}

function trySymlink(target: string, linkPath: string, type: 'file' | 'dir' | 'junction'): boolean {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EPERM' || code === 'EACCES') return false;
    throw err;
  }
}

describe('verifyProjectYamlStatForCache fast path and symlink security', () => {
  it('validates a sharded v2 project using a single realpathSync.native call', () => {
    const { projectDir } = createShardedProject();
    const realpathSpy = vi.spyOn(fs.realpathSync, 'native');

    const verified = verifyProjectYamlStatForCache(projectDir);
    expect(verified).not.toBeNull();
    expect(verified!.canonDirStat).not.toBeNull();
    expect(Object.keys(verified!.shardStats).sort()).toEqual([
      'cards',
      'outline',
      'promises',
      'scenes',
    ]);
    expect(realpathSpy).toHaveBeenCalledTimes(1);
    expect(realpathSpy).toHaveBeenCalledWith(projectDir);
  });

  it('rejects symlinked canon directory (junction works without admin on Windows)', () => {
    const { projectDir, outsideDir, canonDir } = createShardedProject();
    const movedCanon = path.join(outsideDir, 'canon');
    renameSync(canonDir, movedCanon);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    if (!trySymlink(movedCanon, canonDir, linkType)) return;

    expect(verifyProjectYamlStatForCache(projectDir)).toBeNull();
  });

  it('rejects symlinked project.yaml and symlinked canon/*.yaml shards when file symlinks are allowed', () => {
    const { projectDir, outsideDir, projectYaml, cardsShard } = createShardedProject();
    const outsideYaml = path.join(outsideDir, 'project.yaml');
    const outsideCards = path.join(outsideDir, 'cards.yaml');
    writeFileSync(outsideYaml, 'meta:\n  id: evil\n', 'utf8');
    writeFileSync(outsideCards, 'asset_cards: []\n', 'utf8');

    renameSync(cardsShard, `${cardsShard}.bak`);
    if (!trySymlink(outsideCards, cardsShard, 'file')) {
      renameSync(`${cardsShard}.bak`, cardsShard);
      return;
    }
    expect(verifyProjectYamlStatForCache(projectDir)).toBeNull();
    rmBestEffort(cardsShard);
    renameSync(`${cardsShard}.bak`, cardsShard);

    renameSync(projectYaml, `${projectYaml}.bak`);
    if (!trySymlink(outsideYaml, projectYaml, 'file')) return;
    expect(verifyProjectYamlStatForCache(projectDir)).toBeNull();
  });
});

describe('ONNX runtime-only session options', () => {
  it('tunes intraOpNumThreads into [2, 6] without altering EMBEDDING_POLICY or enabling CPU arena', () => {
    expect(DEFAULT_ONNX_INTRA_OP_THREADS).toBeGreaterThanOrEqual(2);
    expect(DEFAULT_ONNX_INTRA_OP_THREADS).toBeLessThanOrEqual(6);
    expect(RUNTIME_SESSION_OPTIONS.intraOpNumThreads).toBe(DEFAULT_ONNX_INTRA_OP_THREADS);
    expect(RUNTIME_SESSION_OPTIONS.enableCpuMemArena).toBe(false);
    expect(RUNTIME_SESSION_OPTIONS.enableMemPattern).toBe(false);
    expect(EMBEDDING_POLICY.sessionOptions.intraOpNumThreads).toBe(2);
  });
});
