import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import { rmBestEffort } from './piDurable/piDurableFixture';
import {
  captureSdkNwmProjectBasis,
  SDK_NWM_EXTRACTION_RECIPE_ID,
} from '../main/graphRag/nativeAuthorityBasis';

const state = vi.hoisted(() => ({ projectPath: '', workId: 'work', registryId: '00001' }));
vi.mock('@closure/storage-engine/db/projectRepository', () => ({
  getProjectById: () => ({ path: state.projectPath }),
}));
vi.mock('../main/fs/sourceObserver', () => ({
  resolveProjectWorkIdentity: () => ({
    ok: true,
    identity: { registryId: state.registryId, workId: state.workId },
  }),
}));
vi.mock('../main/runtime/piDurable/nativeOperationTool', async () => ({
  nativeSourceHash: (await import('@closure/shell-core/core/storeRuntimeCore')).canonicalJsonHash,
}));
const root = mkdtempSync(path.join(tmpdir(), 'sdk-native-basis-'));
let sequence = 0;
beforeEach(() => {
  state.projectPath = path.join(root, String(sequence++));
  state.workId = 'work';
  state.registryId = '00001';
  mkdirSync(state.projectPath);
  allowPath(state.projectPath);
});
afterAll(() => rmBestEffort(root));
const capture = () =>
  captureSdkNwmProjectBasis({
    projectId: '00001',
    projectPath: state.projectPath,
    embeddingRecipeId: 'embedding-recipe',
  });

describe('one host branch and deterministic recipe for SDK indexing and reading', () => {
  it('reuses the registered unversioned manuscript identity across requests', () => {
    const first = capture(),
      next = capture();
    expect(next.branchId).toBe(first.branchId);
    expect(next.recipes).toEqual({
      extraction: SDK_NWM_EXTRACTION_RECIPE_ID,
      embedding: 'embedding-recipe',
    });
    first.assertCurrent();
    next.assertCurrent();
  });
  it('pins the actual Git branch and refuses a switch before final delivery', () => {
    mkdirSync(path.join(state.projectPath, '.git'));
    const head = path.join(state.projectPath, '.git', 'HEAD');
    writeFileSync(head, 'ref: refs/heads/main\n');
    const first = capture();
    writeFileSync(head, 'ref: refs/heads/alternate\n');
    expect(() => first.assertCurrent()).toThrow('project-branch-changed');
    expect(capture().branchId).not.toBe(first.branchId);
  });
  it('keeps same-branch reuse independent from HEAD file metadata', () => {
    mkdirSync(path.join(state.projectPath, '.git'));
    const head = path.join(state.projectPath, '.git', 'HEAD');
    writeFileSync(head, 'ref: refs/heads/main\n');
    const first = capture();
    writeFileSync(head, 'ref: refs/heads/main\r\n');
    first.assertCurrent();
    expect(capture().branchId).toBe(first.branchId);
  });
  it('does not let a project identity change inherit another work branch', () => {
    const first = capture();
    state.workId = 'different-work';
    expect(() => first.assertCurrent()).toThrow('project-branch-changed');
    expect(capture().branchId).not.toBe(first.branchId);
  });
  it('does not silently treat an unsupported gitdir indirection as an unversioned project', () => {
    writeFileSync(path.join(state.projectPath, '.git'), 'gitdir: external\n');
    expect(capture).toThrow('git-directory-unsupported');
  });
});
