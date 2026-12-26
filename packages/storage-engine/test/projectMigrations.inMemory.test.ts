import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyInMemoryProjectMigrations } from '../src/sync/projectMigrations';
import { loadProject } from '../src/sync/localProjectRepository';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('applyInMemoryProjectMigrations — Wave 1A lossless normalization', () => {
  it('normalizes legacy placement (including 999_999 sentinel & chapter 0), location_refs/locationId, and literaryTime without dropping legacy fields', () => {
    const input = {
      meta: { id: 'p-1', name: 'Test', type: 'novel', version: 1 },
      episode_outlines: [
        { id: 'ep-0', index: 0, title: '序章' },
        { id: 'ep-1', index: 1, title: '第一章' },
        { id: 'ep-2', index: 2, title: '第二章' },
      ],
      asset_cards: [
        { id: 'loc-card-1', type: 'location', name: '酒馆' },
        { id: 'char-card-1', type: 'character', name: '林某' },
      ],
      scene_graph: {
        nodes: [
          {
            id: 'sc-unscheduled',
            storyTime: 1,
            presentationOrder: { chapter: 999_999, pos: 0 },
            location_refs: ['loc-old-1', 'loc-card-1'],
            locationId: 'loc-legacy-single',
            assetRefs: ['loc-card-1', 'char-card-1', 'loc:street'],
            storyTimeLabel: '第三天黄昏',
          },
          {
            id: 'sc-chapter-index-sentinel',
            storyTime: 2,
            chapterIndex: 999_999,
          },
          {
            id: 'sc-ch0',
            storyTime: 0,
            presentationOrder: { chapter: 0, pos: 2 },
          },
          {
            id: 'sc-span',
            storyTime: 5,
            presentationOrder: { chapter: 999_999, pos: 0 },
            presentationSpans: [
              { episodeId: 'ep-1', pos: 1 },
              { episodeId: 'ep-2', pos: 0 },
            ],
          },
          {
            id: 'sc-orphan-order',
            storyTime: 9,
            presentationOrder: { chapter: 77, pos: 3 },
          },
          {
            id: 'sc-plan-ref',
            storyTime: 4,
            episodeId: 'ep-1',
            presentationOrder: { chapter: 1, pos: 0 },
            timePlanRef: { planId: 'plan-1' },
          },
        ],
        edges: [],
        lines: [],
      },
    };

    const once = applyInMemoryProjectMigrations(structuredClone(input));
    const nodes = Object.fromEntries(
      once.scene_graph.nodes.map((n: Record<string, any>) => [n.id, n]),
    );

    // 999_999 sentinel -> unscheduled (legacy presentationOrder preserved)
    expect(nodes['sc-unscheduled'].placement).toEqual({ status: 'unscheduled' });
    expect(nodes['sc-unscheduled'].presentationOrder).toEqual({ chapter: 999_999, pos: 0 });
    expect(nodes['sc-chapter-index-sentinel'].placement).toEqual({ status: 'unscheduled' });

    // locations merged & deduped using location asset_cards (location_refs preserved)
    expect(nodes['sc-unscheduled'].locationIds).toEqual([
      'loc-old-1',
      'loc-card-1',
      'loc-legacy-single',
    ]);
    expect(nodes['sc-unscheduled'].location_refs).toEqual(['loc-old-1', 'loc-card-1']);

    // prefix fallback when no location asset_cards are present
    const prefixOnly = applyInMemoryProjectMigrations({
      meta: { id: 'p-prefix', name: 'Prefix', type: 'novel', version: 1 },
      scene_graph: {
        nodes: [
          {
            id: 'sc-p',
            storyTime: 1,
            presentationOrder: { chapter: 0, pos: 0 },
            assetRefs: ['loc:street', 'char:hero'],
          },
        ],
        edges: [],
        lines: [],
      },
    });
    expect(prefixOnly.scene_graph.nodes[0].locationIds).toEqual(['loc:street']);

    // literaryTime parsed from storyTimeLabel (legacy label preserved)
    expect(nodes['sc-unscheduled'].literaryTime).toMatchObject({
      tier: 1,
      dayOffset: 3,
      timeOfDay: '黄昏',
      rawLabel: '第三天黄昏',
    });
    expect(nodes['sc-unscheduled'].storyTimeLabel).toBe('第三天黄昏');

    // chapter 0 properly scheduled
    expect(nodes['sc-ch0'].placement).toEqual({
      status: 'scheduled',
      episodeIds: ['ep-0'],
      orderInChapter: 2,
      span: 'single',
    });

    // presentationSpans wins over 999_999 sentinel
    expect(nodes['sc-span'].placement).toEqual({
      status: 'scheduled',
      episodeIds: ['ep-1', 'ep-2'],
      orderInChapter: 1,
      span: 'multi',
    });

    // orphan presentationOrder.chapter keeps placement unset rather than erasing chapter ordinal
    expect(nodes['sc-orphan-order'].placement).toBeUndefined();

    // Tier 3 timePlanRef projected into literaryTime without mutating top-level timePlanRef
    expect(nodes['sc-plan-ref'].timePlanRef).toEqual({ planId: 'plan-1' });
    expect(nodes['sc-plan-ref'].literaryTime).toMatchObject({
      tier: 3,
      timePlanRef: { planId: 'plan-1' },
    });

    // Idempotency
    const twice = applyInMemoryProjectMigrations(structuredClone(once));
    expect(twice).toEqual(once);
  });

  it('normalizes legacy promise beats/arrangements/occurrences and HTML meta comments with strict fail-closed ratingScope', () => {
    const adultComment =
      '<!-- closure-foreshadow-meta: {"ratingScope":"adult_only","lockedFields":["summary"],"volumeId":"vol-2"} -->';
    const malformedComment = '<!-- closure-foreshadow-meta: {broken';

    const input = {
      meta: { id: 'p-2', name: 'Promise Test', type: 'novel', version: 1 },
      promise_registry: {
        promises: [
          {
            id: 'pr-adult-comment',
            title: '暗线',
            summary: '秘密约定',
            category: 'setup_payoff',
            notes: `备注正文\n${adultComment}`,
          },
          {
            id: 'pr-malformed',
            title: '损坏注释',
            summary: '应 fail-closed',
            category: '身世之谜',
            notes: malformedComment,
          },
          {
            id: 'pr-snake-scope',
            title: '蛇形字段',
            summary: '旧 rating_scope',
            rating_scope: 'adult_only',
          },
          {
            id: 'pr-invalid-scope',
            title: '未知分级',
            summary: '非法 ratingScope 应 fail-closed',
            ratingScope: 'r18_custom',
          },
          {
            id: 'pr-general',
            title: '普通伏笔',
            summary: '安全条目',
            category: 'power_showcase',
          },
        ],
        beats: [
          { id: 'b-superseded', promiseId: 'pr-adult-comment', sceneRef: 'sc-1', kind: 'plant' },
          {
            id: 'b-legacy-claimed',
            promiseId: 'pr-adult-comment',
            sceneRef: 'sc-2',
            kind: 'setback',
            grounding: '原文引句',
          },
        ],
        arrangements: [
          {
            id: 'arr-1',
            promiseId: 'pr-adult-comment',
            episodeId: 'ep-1',
            sceneRef: 'sc-1',
            kind: 'plant',
            legacyBeatId: 'b-superseded',
          },
        ],
        occurrences: [
          {
            id: 'occ-1',
            promiseId: 'pr-adult-comment',
            kind: 'payoff',
            episodeId: 'ep-3',
            publicationSetId: 'pub-1',
            groundingRef: {
              kind: 'published-source-span',
              version: 1,
              episodeId: 'ep-3',
              sourceRef: {
                work: { namespace: 'project', registryId: '00001', workId: 'p-2' },
                domain: 'chapter-file',
                sourceId: 'ep-3',
                clock: 'chapter-file-sha',
                revision: 'b'.repeat(64),
                contentHash: 'a'.repeat(64),
                locator: { kind: 'chapter-file', key: 'chapters/ep-3.md' },
              },
              span: {
                coordinateSpace: 'chapter-body-bom-stripped-crlf-lf',
                bodyStart: 0,
                bodyEnd: 4,
                fullStart: 0,
                fullEnd: 4,
                spanSha256: 'c'.repeat(64),
              },
            },
            semanticClaim: {
              conclusion: 'fulfills',
              basisRefs: [
                {
                  work: { namespace: 'project', registryId: '00001', workId: 'p-2' },
                  domain: 'chapter-file',
                  sourceId: 'ep-3',
                  clock: 'chapter-file-sha',
                  revision: 'b'.repeat(64),
                  contentHash: 'a'.repeat(64),
                  locator: { kind: 'chapter-file', key: 'chapters/ep-3.md' },
                },
              ],
            },
          },
        ],
      },
    };

    const migrated = applyInMemoryProjectMigrations(structuredClone(input));
    const byId = Object.fromEntries(
      migrated.promise_registry.promises.map((p: Record<string, any>) => [p.id, p]),
    );

    // Fail-closed ratingScope + preserved HTML comments
    expect(byId['pr-adult-comment'].ratingScope).toBe('adult_only');
    expect(byId['pr-adult-comment'].notes).toContain(adultComment);
    expect(byId['pr-adult-comment'].lockedFields).toEqual(['summary']);
    expect(byId['pr-adult-comment'].volumeId).toBe('vol-2');
    expect(byId['pr-adult-comment'].category).toBe('plot_hook');
    expect(byId['pr-adult-comment'].customTag).toBe('setup_payoff');

    expect(byId['pr-malformed'].ratingScope).toBe('adult_only');
    expect(byId['pr-malformed'].notes).toBe(malformedComment);
    expect(byId['pr-malformed'].category).toBe('mystery');
    expect(byId['pr-malformed'].customTag).toBe('身世之谜');

    expect(byId['pr-snake-scope'].ratingScope).toBe('adult_only');
    expect(byId['pr-invalid-scope'].ratingScope).toBe('adult_only');
    expect(byId['pr-general'].ratingScope).toBe('general');
    expect(byId['pr-general'].category).toBe('power_system');
    expect(byId['pr-general'].customTag).toBe('power_showcase');

    // Unified track-separated milestones + legacy arrays preserved
    expect(byId['pr-adult-comment'].milestones.map((m: any) => [m.id, m.track, m.beat])).toEqual([
      ['arr-1', 'planned', 'plant'],
      ['b-legacy-claimed', 'manuscript_claimed', 'twist'],
      ['occ-1', 'manuscript_verified', 'payoff'],
    ]);
    expect(migrated.promise_registry.beats).toHaveLength(2);
    expect(migrated.promise_registry.arrangements).toHaveLength(1);
    expect(migrated.promise_registry.occurrences).toHaveLength(1);
  });

  it('keeps loadProject strictly read-only on disk', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'closure-mig-ro-'));
    tempDirs.push(dir);
    const yamlPath = path.join(dir, 'project.yaml');
    const raw = `meta:
  id: ro-project
  name: Readonly Check
  type: novel
  version: 1
  created_at: 2026-01-01T00:00:00Z
  updated_at: 2026-01-01T00:00:00Z
storyboard:
  shots: []
scene_graph:
  nodes:
    - id: sc-legacy
      storyTime: 2
      storyTimeLabel: 次日清晨
      presentationOrder:
        chapter: 999999
        pos: 0
      role: normal
      lineTags: []
      location_refs:
        - loc-inn
  edges: []
  lines: []
  art_overrides: []
  version: 0
  updatedBy: agent
`;
    writeFileSync(yamlPath, raw, 'utf-8');
    const loaded = loadProject(dir);
    expect(loaded).not.toBeNull();
    const sc = loaded!.scene_graph!.nodes[0]!;
    expect(sc.placement).toEqual({ status: 'unscheduled' });
    expect(sc.locationIds).toEqual(['loc-inn']);
    expect(sc.literaryTime?.timeOfDay).toBe('清晨');
    expect(readFileSync(yamlPath, 'utf-8')).toBe(raw);
  });
});
