import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { createEmptyProjectDocument, saveProject } from '../main/sync';
import {
  bootstrapAtlasFromProjectWork,
  readAtlasProjectSnapshot,
} from '../main/atlas/atlasEcosystemIpc';

const tempDirs: string[] = [];

async function createMixedTrackProject(): Promise<string> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-atlas-dualtrack-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'maps'), { recursive: true });
  const doc = createEmptyProjectDocument('DualTrack Atlas Union', 'novel');
  doc.meta.id = 'proj-dualtrack-union';
  doc.asset_cards = [
    {
      id: 'loc-safe',
      type: 'location',
      name: '青石镇',
      status: 'active',
      tags: [],
      relationships: [],
      sourceRefs: [],
    } as never,
    {
      id: 'loc-adult',
      type: 'location',
      name: '秘阁',
      status: 'active',
      ratingScope: 'adult_only',
      tags: ['R18'],
      relationships: [],
      sourceRefs: [],
    } as never,
  ];
  doc.episode_outlines = [
    { id: 'ep-safe', index: 0, title: '清晨集市' } as never,
    { id: 'ep-adult', index: 1, title: '隐秘章', ratingScope: 'adult_only' } as never,
  ];
  doc.scene_graph = {
    version: 1,
    updatedBy: 'agent',
    edges: [],
    lines: [],
    art_overrides: [],
    nodes: [
      {
        id: 'sc-safe',
        title: '集市晨景',
        storyTime: 0,
        episodeId: 'ep-safe',
        placement: { status: 'scheduled', episodeIds: ['ep-safe'] },
        locationIds: ['loc-safe'],
        location_refs: ['loc-safe'],
        presentationOrder: { chapter: 0, pos: 0 },
        role: 'normal',
        lineTags: [],
      } as never,
      {
        id: 'sc-mixed-loc',
        title: '混存地点场',
        storyTime: 1,
        episodeId: 'ep-safe',
        placement: { status: 'scheduled', episodeIds: ['ep-safe'] },
        locationIds: ['loc-safe'],
        location_refs: ['loc-adult'],
        presentationOrder: { chapter: 0, pos: 1 },
        role: 'normal',
        lineTags: [],
      } as never,
      {
        id: 'sc-mixed-ep',
        title: '混存章位场',
        storyTime: 2,
        episodeId: 'ep-adult',
        placement: { status: 'scheduled', episodeIds: ['ep-safe'] },
        presentationSpans: [{ episodeId: 'ep-adult', pos: 0 }],
        locationIds: ['loc-safe'],
        presentationOrder: { chapter: 0, pos: 2 },
        role: 'normal',
        lineTags: [],
      } as never,
    ],
  };
  saveProject(dir, doc);
  const outlinePath = path.join(dir, 'canon', 'outline.yaml');
  const outlineObj = YAML.parse(readFileSync(outlinePath, 'utf8')) as {
    episode_outlines?: Array<Record<string, unknown>>;
  };
  const adultEp = outlineObj.episode_outlines?.find((ep) => ep.id === 'ep-adult');
  if (adultEp) adultEp.ratingScope = 'adult_only';
  writeFileSync(outlinePath, YAML.stringify(outlineObj), 'utf8');
  await bootstrapAtlasFromProjectWork(dir, {
    mode: 'topology',
    includeIds: ['loc-safe'],
    title: '主图',
  });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('readAtlasProjectSnapshot fail-closed dual-track union', () => {
  it('excludes scenes carrying residual adult location_refs or episodeId/presentationSpans despite safe placement/locationIds', async () => {
    const dir = await createMixedTrackProject();
    const snapshot = await readAtlasProjectSnapshot(dir);
    const safeLoc = snapshot.locationBindings.find((loc) => loc.locationId === 'loc-safe');
    expect(safeLoc).toBeDefined();
    expect(safeLoc?.sceneIds).toEqual(['sc-safe']);
    expect(safeLoc?.sceneIds).not.toContain('sc-mixed-loc');
    expect(safeLoc?.sceneIds).not.toContain('sc-mixed-ep');
  });
});
