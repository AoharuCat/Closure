import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAdultOnlyAssetCard } from '@closure/shared-contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getParsedProjectDocumentCacheStats,
  invalidateParsedProjectDocumentCache,
  loadProject,
  readCachedRawProjectYamlWithSha,
  readStrictCachedProjectDocument,
  readStrictCachedProjectDocumentReadonly,
  resetParsedProjectDocumentCacheStats,
} from '../main/sync';
import { rmBestEffort } from './rmBestEffort';

function makeProjectYaml(extraSections = ''): string {
  return `meta:
  id: proj-cold-cache
  name: 冷缓存双轨校验测试
  type: novel
  version: 1
  created_at: "2026-12-21T00:00:00.000Z"
  updated_at: "2026-12-21T00:00:00.000Z"
storyboard:
  shots: []
asset_cards:
  - id: char-public
    type: character
    name: 林清河
    status: active
    summary: 普通公开角色
  - id: char-adult
    type: character
    name: 暗夜魅影
    status: active
    ratingScope: adult_only
    summary: 纯成人轨角色档案
${extraSections}`;
}

describe('projectDocumentCache legacyFields preservation & strict fail-closed', () => {
  let tmpRoot = '';
  let projectDir = '';

  beforeEach(() => {
    invalidateParsedProjectDocumentCache();
    resetParsedProjectDocumentCacheStats();
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-doc-cache-legacy-'));
    projectDir = path.join(tmpRoot, 'book');
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(path.join(projectDir, 'project.yaml'), makeProjectYaml(), 'utf8');
  });

  afterEach(() => {
    invalidateParsedProjectDocumentCache();
    if (tmpRoot) {
      rmBestEffort(tmpRoot);
      tmpRoot = '';
    }
  });

  it('preserves adult_only legacyFields when cold cache is populated by readCachedRawProjectYamlWithSha before loadProject', () => {
    invalidateParsedProjectDocumentCache();
    resetParsedProjectDocumentCacheStats();

    const rawHit = readCachedRawProjectYamlWithSha(projectDir, { populateOnMiss: true });
    expect(rawHit).not.toBeNull();
    const rawCards = rawHit?.doc.asset_cards as Array<Record<string, unknown>> | undefined;
    const rawAdult = rawCards?.find((c) => c.id === 'char-adult');
    // rawParsed must stay untouched raw logical YAML (with ratingScope, without synthesized legacyFields).
    expect(rawAdult?.ratingScope).toBe('adult_only');
    expect(rawAdult?.legacyFields).toBeUndefined();

    const loaded = loadProject(projectDir);
    expect(loaded).not.toBeNull();
    expect(getParsedProjectDocumentCacheStats().hits).toBeGreaterThanOrEqual(1);

    const adultCard = loaded?.asset_cards?.find((c) => c.id === 'char-adult');
    expect(adultCard).toBeDefined();
    expect(adultCard?.legacyFields).toContainEqual({
      path: '/ratingScope',
      value: 'adult_only',
    });
    expect(isAdultOnlyAssetCard(adultCard)).toBe(true);

    const publicCard = loaded?.asset_cards?.find((c) => c.id === 'char-public');
    expect(publicCard).toBeDefined();
    expect(isAdultOnlyAssetCard(publicCard)).toBe(false);
  });

  it('preserves adult_only legacyFields on direct cold reads via readStrictCachedProjectDocument and readonly variant', () => {
    invalidateParsedProjectDocumentCache();
    const mutableSnap = readStrictCachedProjectDocument(projectDir);
    expect(mutableSnap).not.toBeNull();
    const mutableAdult = mutableSnap?.document.asset_cards?.find((c) => c.id === 'char-adult');
    expect(mutableAdult?.legacyFields).toContainEqual({
      path: '/ratingScope',
      value: 'adult_only',
    });
    expect(isAdultOnlyAssetCard(mutableAdult)).toBe(true);

    invalidateParsedProjectDocumentCache();
    const readonlySnap = readStrictCachedProjectDocumentReadonly(projectDir);
    expect(readonlySnap).not.toBeNull();
    const readonlyAdult = readonlySnap?.document.asset_cards?.find((c) => c.id === 'char-adult');
    expect(readonlyAdult?.legacyFields).toContainEqual({
      path: '/ratingScope',
      value: 'adult_only',
    });
    expect(isAdultOnlyAssetCard(readonlyAdult)).toBe(true);
  });

  it('remains strict fail-closed on unmigrated/invalid schema even when preserveNarrativeLegacyFields would coerce relationType', () => {
    const invalidDir = path.join(tmpRoot, 'invalid-relation-type');
    mkdirSync(invalidDir, { recursive: true });
    writeFileSync(
      path.join(invalidDir, 'project.yaml'),
      makeProjectYaml(`relationship_graph:
  nodes:
    - id: n1
      label: 林清河
      type: character
    - id: n2
      label: 暗夜魅影
      type: character
  edges:
    - id: e1
      from: n1
      to: n2
      relationType: unmigrated_invalid_relation_type
`),
      'utf8',
    );

    invalidateParsedProjectDocumentCache();
    expect(readStrictCachedProjectDocument(invalidDir)).toBeNull();
    expect(readCachedRawProjectYamlWithSha(invalidDir, { populateOnMiss: true })).toBeNull();
    expect(getParsedProjectDocumentCacheStats().size).toBe(0);
  });
});
