import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import git from 'isomorphic-git';
import { parse as parseYaml } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { testState, ipcHandle, ipcRemoveHandler } = vi.hoisted(() => ({
  testState: {
    homeDir: '',
    userDataDir: '',
  },
  ipcHandle: vi.fn(),
  ipcRemoveHandler: vi.fn(),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return {
    ...actual,
    homedir: () => testState.homeDir || actual.tmpdir(),
  };
});

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => {
      if (name === 'userData') return testState.userDataDir;
      return testState.homeDir;
    },
  },
  ipcMain: {
    handle: ipcHandle,
    removeHandler: ipcRemoveHandler,
  },
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

import { loadProjectWithQuarantine } from '../main/sync';
import { loadChapterRuleOverridesMapSync } from '@closure/desktop-agent';
import {
  cardSchemaSpecSchema,
  checkCharacterTierCompleteness,
  findDanglingSceneRefs,
  parseSettingMdLockedSegments,
  projectDocumentSchema,
  resolveChapterIdsForEpisode,
  resolveGenrePresetBundle,
  validateSceneGraph,
  visualStylePackSchema,
  writingRulesConfigSchema,
} from '@closure/shared-contracts';
import { VISUAL_STUDIO_IPC_CHANNELS } from '@closure/shared-contracts/contracts/channels';
import { IMAGE_STUDIO_CHANNEL } from '@closure/shared-contracts/contracts/image-studio';
import { readAtlasDocument } from '../../../../../packages/shared-contracts/src/atlas/document';
import { queryRoute } from '../../../../../packages/shared-contracts/src/atlas/route';
import {
  computeCalibratedTravelRoute,
  readNarrativeSpatialExtension,
  readSpatialFogExtension,
} from '../../../../../packages/shared-contracts/src/atlas/travel-calibration';
import { validateAtlasWorkspace } from '../../../../../packages/shared-contracts/src/atlas/validation';
import { readManagedAtlasAsset } from '@closure/creative-domains/atlas/managedAssets';
import { admitRegisteredProjectIdentity } from '../main/bootstrap/identityMigrationStartup';
import { readCharacterGraphAvatars } from '../main/characterGraph/avatars';
import { listAssets } from '@closure/storage-engine/db/assetRepository';
import { closeDb, getDb, isDbOpen } from '@closure/storage-engine/db';
import {
  SHOWCASE_SANDBOX_PROJECT_ID,
  clearEphemeralShowcaseProject,
  ensureProject,
  getProject,
  getProjectById,
  listProjects,
  registerEphemeralShowcaseProject,
  touchProject,
} from '@closure/storage-engine/db/projectRepository';
import {
  listAllVisualAssetUses,
  listVisualAssets,
} from '@closure/storage-engine/db/visualRegistryRepository';
import { listCustomWorldTables } from '@closure/storage-engine/db/worldCustomTablesRepository';
import {
  listActorAgendaClocks,
  listCausalRipples,
  listFactionWorldClocks,
} from '../main/db/worldSimV2Repository';
import { resolveProjectWorkIdentity } from '../main/fs/sourceObserver';
import { registerAssetIpc } from '../main/ipc/assetIpc';
import { registerImageStudioIpc } from '../main/ipc/imageStudioIpc';
import { projectMetaToLegacyShape, resolveProjectCoverImage } from '../main/ipc/projectMetaIpc';
import {
  SHOWCASE_TEMPLATE_STAMP_REL,
  closeShowcaseSandbox,
  computeShowcaseTemplateFingerprint,
  prepareShowcaseSandbox,
  purgeShowcaseGlobalSqliteData,
  registerShowcaseSandboxIpc,
  resolveShowcaseTemplateDir,
} from '../main/ipc/showcaseSandboxIpc';
import { seedShowcaseMaterialAndDecon } from '../main/ipc/showcaseSandboxSeed';
import { loadShowcaseDirectorSeed } from '../main/ipc/showcaseVisualDirectorSeed';
import { registerVisualDirectorIpc } from '../main/ipc/visualDirectorIpc';
import { registerWorldCustomTablesIpc } from '../main/ipc/worldIpc';
import { readQualifiedReadContextFacts } from '@closure/pi-runtime-host/runtime/piDurable/readQualifiedReadContextFacts';
import { rmBestEffort } from './rmBestEffort';

function countBodyChars(markdown: string): number {
  const withoutFm = markdown.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const withoutHeading = withoutFm.replace(/^#\s+.*$/m, '');
  return withoutHeading.replace(/\s+/g, '').length;
}

describe('Showcase project template & ephemeral sandbox isolation', () => {
  let rootTempDir = '';

  beforeEach(() => {
    ipcHandle.mockReset();
    ipcRemoveHandler.mockReset();
    clearEphemeralShowcaseProject();
    rootTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'closure-showcase-sandbox-'));
    testState.homeDir = path.join(rootTempDir, 'home');
    testState.userDataDir = path.join(rootTempDir, 'userData');
    fs.mkdirSync(testState.homeDir, { recursive: true });
    fs.mkdirSync(testState.userDataDir, { recursive: true });
  });

  afterEach(async () => {
    await closeShowcaseSandbox({ userDataDir: testState.userDataDir, removeFiles: true }).catch(
      () => {},
    );
    clearEphemeralShowcaseProject();
    closeDb();
    if (rootTempDir) {
      rmBestEffort(rootTempDir);
      rootTempDir = '';
    }
  });

  it('validates bundled 《魔法少女米浴》 showcase-project A+B schemas, genre bus, episodeRefs, atlas routing, tier completeness, visual kit, and size < 650 KB', () => {
    const templateDir = resolveShowcaseTemplateDir();
    const readText = (rel: string) => fs.readFileSync(path.join(templateDir, rel), 'utf8');
    const readJson = (rel: string) => JSON.parse(readText(rel));
    expect(fs.existsSync(path.join(templateDir, 'project.yaml'))).toBe(true);

    // 1. Total template size strictly < 650 KB (far below 1.2 MiB packaging ceiling)
    let totalBytes = 0;
    const walkSize = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walkSize(full);
        else totalBytes += fs.statSync(full).size;
      }
    };
    walkSize(templateDir);
    expect(totalBytes).toBeGreaterThan(20_000);
    expect(totalBytes).toBeLessThan(650 * 1024);
    expect(totalBytes).toBeLessThan(1.2 * 1024 * 1024);

    // 2. ProjectDocument schema + dual-track SP chapter + episodeRefs + genre bus + guardrails
    const loaded = loadProjectWithQuarantine(templateDir);
    expect(loaded.quarantined).toBeNull();
    expect(loaded.document).not.toBeNull();
    const doc = projectDocumentSchema.parse(loaded.document);
    expect(doc.meta.id).toBe('work-showcase-rice-shower');
    expect(doc.meta.project_id).toBe(SHOWCASE_SANDBOX_PROJECT_ID);
    expect(doc.meta.name).toBe('魔法少女米浴');
    expect(doc.meta.type).toBe('novel');
    expect(doc.meta.cover_image).toBe('assets/images/cover.webp');
    expect(doc.meta.content_rating?.r18).toBe(false);
    expect(doc.meta.content_rating?.sex).toBe('S1');

    // A1: Genre bus must resolve accurately without falling back to urban bundle
    const resolvedGenre = resolveGenrePresetBundle(
      doc.creative_brief?.genre_tags,
      'dual_track_hybrid',
    );
    expect(resolvedGenre.isFallback).toBe(false);
    expect(resolvedGenre.primary.bundleId).not.toBe('bundle-domain-urban');
    expect(resolvedGenre.playbookIds.length).toBeGreaterThanOrEqual(2);

    // A2: Explicit chapter -> episodeRefs mapping eliminates off-by-one bug
    const chapters = doc.novel?.chapters ?? [];
    expect(chapters.map((c) => c.id)).toEqual(['ch01', 'ch02', 'sp01', 'ch03']);
    expect(chapters.find((c) => c.id === 'ch01')?.episodeRefs).toEqual(['ep-01']);
    expect(chapters.find((c) => c.id === 'ch02')?.episodeRefs).toEqual(['ep-02']);
    expect(chapters.find((c) => c.id === 'sp01')?.episodeRefs).toEqual([]);
    expect(chapters.find((c) => c.id === 'ch03')?.episodeRefs).toEqual(['ep-03']);
    expect(resolveChapterIdsForEpisode(doc.episode_outlines, chapters, 'ep-03')).toEqual(['ch03']);
    expect(resolveChapterIdsForEpisode(doc.episode_outlines, chapters, 'ep-04')).toEqual([]);

    const spChapter = chapters.find((c) => c.id === 'sp01');
    expect(spChapter?.chapter_kind).toBe('interlude_bonus');
    expect(spChapter?.display_number).toBe('2.5');
    expect(spChapter?.distribution_mode).toBe('internal_unlocked');
    expect(spChapter?.canon_memory_policy).toBe('facts_only_sanitized');
    expect(spChapter?.source_mainline_chapter_id).toBe('ch02');
    expect(spChapter?.sanitized_fact_summary?.length).toBeGreaterThan(20);

    for (const [rel, expectedProv] of [
      ['chapters/ch01.md', 'human_locked'],
      ['chapters/ch02.md', 'human_edited'],
      ['chapters/ch03.md', 'ai_generated'],
      ['chapters/sp01.md', 'human_locked'],
    ] as const) {
      const md = readText(rel);
      expect(countBodyChars(md)).toBeGreaterThanOrEqual(900);
      expect(countBodyChars(md)).toBeLessThanOrEqual(1500);
      expect(md).toContain(`author_provenance: ${expectedProv}`);
    }

    // A6 + B1: Legal guardrail pack ID, zero deprecated empty arrays in raw YAML, full Wave 7 tier completeness
    expect(doc.world_setting?.world_guardrails?.presetPackId).toBe('hybrid-multi-guard');
    expect(doc.world_setting?.society_and_ecology?.power_regime).toBeTruthy();
    const rawWs =
      (parseYaml(readText('project.yaml')) as { world_setting?: object }).world_setting ?? {};
    for (const k of ['locations', 'rules', 'power_structures', 'taboos', 'visual_language']) {
      expect(Object.prototype.hasOwnProperty.call(rawWs, k)).toBe(false);
    }

    const characterCards = (doc.asset_cards ?? []).filter((c) => c.type === 'character');
    expect(characterCards.length).toBe(4);
    for (const card of characterCards) {
      expect(card.characterTier).toBeDefined();
      const completeness = checkCharacterTierCompleteness(card, doc.growth_curve);
      expect(
        completeness.complete,
        `${card.id} missing: ${completeness.missingAnchors.join(',')}`,
      ).toBe(true);
    }
    const riceCard = doc.asset_cards?.find(
      (c) => c.id === 'char-rice-shower' && c.type === 'character',
    );
    expect(riceCard?.locked).toBe(true);
    expect(riceCard?.lockScope).toBe('core_identity');
    if (riceCard?.type === 'character') {
      expect(riceCard.masqueradeIdentities?.length).toBeGreaterThanOrEqual(1);
      expect(riceCard.evolutionStages?.length).toBe(4);
    }
    const daggerCard = doc.asset_cards?.find(
      (c) => c.id === 'gf-blue-rose-dagger' && c.type === 'golden_finger',
    );
    if (daggerCard?.type === 'golden_finger') {
      expect(daggerCard.suppressionArcs?.some((a) => a.fromEpisodeId === 'ep-05')).toBe(true);
    }
    expect(doc.asset_cards?.some((c) => c.id === 'loc-library' && c.type === 'location')).toBe(
      true,
    );

    // B1: Custom card-schema.yaml validates cleanly
    const parsedCardSchema = cardSchemaSpecSchema.parse(
      parseYaml(readText('.closure/setting/card-schema.yaml')),
    );
    expect(parsedCardSchema.customFields.some((f) => f.key === 'night_mist_sync_rate')).toBe(true);
    expect(parsedCardSchema.customFields.some((f) => f.key === 'barrier_clearance')).toBe(true);

    // B2: Structure V3 (story_units, episode_outlines, zero isolated scene nodes, arc_registry)
    expect(doc.outline_v2?.phases?.length).toBe(2);
    const allUnits = (doc.outline_v2?.phases ?? []).flatMap((p) => p.story_units ?? []);
    expect(allUnits.length).toBe(4);
    expect(doc.episode_outlines?.length).toBe(10);
    for (const ep of doc.episode_outlines ?? []) {
      expect(ep.unit_ref).toBeTruthy();
      expect(ep.conflict_chain?.inciting_cause).toBeTruthy();
      expect(Array.from(ep.title).length).toBeGreaterThanOrEqual(2);
      expect(Array.from(ep.title).length).toBeLessThanOrEqual(24);
    }
    expect(doc.arc_registry?.beats.length).toBeGreaterThanOrEqual(4);

    const sg = doc.scene_graph!;
    expect(sg.lines.length).toBe(5);
    expect(sg.nodes.length).toBe(26);
    expect(sg.edges.length).toBe(35);
    expect(
      sg.nodes.some((n) => n.id === 'node-ch04-belltower' && n.presentationOrder.chapter === 3),
    ).toBe(true);
    for (let ch = 0; ch < 10; ch += 1) {
      expect(
        sg.nodes.filter((n) => n.presentationOrder.chapter === ch).length,
      ).toBeGreaterThanOrEqual(2);
    }
    const sgIssues = validateSceneGraph(sg);
    expect(sgIssues.filter((i) => i.severity === 'error' || i.severity === 'warning')).toEqual([]);
    expect(sgIssues.filter((i) => i.code === 'isolated-node')).toEqual([]);
    expect(
      findDanglingSceneRefs({
        infoRelease: doc.info_release_map,
        promiseLedger: doc.promise_registry,
        sceneGraph: sg,
      }),
    ).toEqual([]);

    // B4: Subjective cognitive mismatch edge for 星野葵
    expect(
      doc.relationship_graph?.edges.some(
        (e) =>
          e.id === 'rel-aoi-rice-subjective-roommate' &&
          e.assertionKind === 'subjective' &&
          e.perspectiveCardId === 'char-hoshino-aoi',
      ),
    ).toBe(true);

    // B6: WritingRules aligned with A1 primary bundle & light-novel ensemble defaults
    const parsedRules = writingRulesConfigSchema.parse(readJson('settings/writing-rules.json'));
    expect(parsedRules.bookDistributionProfile).toBe('dual_track_hybrid');
    expect(parsedRules.fiveStageStyle?.opening?.sourceSuiteId).toBe(
      resolvedGenre.primary.styleSuiteId,
    );
    expect(parsedRules.fiveStageStyle?.proseNarrative?.sourceSuiteId).toBe(
      resolvedGenre.primary.styleSuiteId,
    );
    expect(parsedRules.chapterTitlePolicy?.defaultRule?.presetCardId).toBeTruthy();
    expect(parsedRules.cameraDiscipline?.contextualSubPacks?.baseStylePack).toBe('light_ensemble');
    expect(parsedRules.cameraDiscipline?.rhetoric?.registerPurityMode).toBe('light_acg');
    expect(parsedRules.cameraDiscipline?.rhetoric?.projectCustomLexicon?.length).toBeGreaterThan(0);

    // A3 + B3 + B5: Atlas routing, travel calibration, fog/narrative-spatial extensions, and base image
    const rawAtlas = readText('maps/atlas.json');
    expect(rawAtlas).not.toContain('银杏林荫道');
    expect(rawAtlas).toContain('学园银杏通学道（280m · 步行5分钟）');
    const atlasResult = readAtlasDocument(rawAtlas, SHOWCASE_SANDBOX_PROJECT_ID);
    expect(atlasResult.status).toBe('ok');
    if (atlasResult.status === 'ok') {
      const ws = atlasResult.workspace;
      expect(validateAtlasWorkspace(ws)).toEqual([]);
      expect(Object.keys(ws.maps).length).toBeGreaterThanOrEqual(1);
      expect(Object.keys(ws.objects).length).toBeGreaterThanOrEqual(6);
      expect(ws.objects['obj-library']?.locationId).toBe('loc-library');
      expect(ws.objects['obj-belltower']?.parentObjectId).toBe('obj-campus-ring');
      expect(
        readSpatialFogExtension(ws.connections['conn-greenhouse-belltower']?.extensions)
          ?.defaultVisibility,
      ).toBe('rumored');
      expect(
        readSpatialFogExtension(ws.objects['obj-breakwater-tower']?.extensions)?.defaultVisibility,
      ).toBe('secret_author_only');
      expect(
        readNarrativeSpatialExtension(ws.objects['obj-belltower']?.extensions)?.controlStatus,
      ).toBe('besieged');
      expect(ws.maps['map-st-trecent']?.baseImageRef).toBe('asset-campus-map');

      const routeRes = queryRoute(ws, {
        fromObjectId: 'obj-dorm3',
        toObjectId: 'obj-belltower',
        metric: 'distance',
        graphComplete: true,
        qualify: () => 'true',
      });
      expect(routeRes.status).toBe('satisfied');
      expect(routeRes.reachable).toBe('true');
      expect(routeRes.objectIds[0]).toBe('obj-dorm3');
      expect(routeRes.objectIds[routeRes.objectIds.length - 1]).toBe('obj-belltower');
      expect(routeRes.total).toBeGreaterThan(0);

      const calibrated = computeCalibratedTravelRoute(ws, {
        fromObjectId: 'obj-dorm3',
        toObjectId: 'obj-belltower',
        speedProfile: 'mortal_foot',
        qualify: () => 'true',
      });
      expect(calibrated.status).toBe('satisfied');
      expect(calibrated.reachable).toBe('true');
      expect(calibrated.durationQualification).toBe('resolved');
      expect(calibrated.estimatedHours).toBeGreaterThan(0);
      expect(calibrated.totalDistanceMeters).toBeGreaterThan(0);
    }

    // B5: Visual style pack & bundled images
    const rawStylePacks = readJson('assets/images/visual-style-packs.json') as unknown[];
    expect(Array.isArray(rawStylePacks) && rawStylePacks.length >= 1).toBe(true);
    expect(visualStylePackSchema.parse(rawStylePacks[0]).lockedForBook).toBe(true);
    for (const relImg of [
      'assets/images/cover.webp',
      'assets/images/avatar-rice.webp',
      'assets/images/avatar-bourbon.webp',
      'assets/images/avatar-aoi.webp',
      'assets/images/avatar-stardust.webp',
      'assets/images/campus-map.webp',
      'maps/assets/campus-map.jpg',
    ]) {
      expect(fs.existsSync(path.join(templateDir, relImg)), `missing ${relImg}`).toBe(true);
    }

    const rawReplay = readJson('.closure/showcase-replay.json') as Record<string, unknown>;
    expect(typeof rawReplay.closureReply).toBe('string');
    expect(typeof rawReplay.liuliReply).toBe('string');

    // Flat chapter-rule-overrides.json parsed cleanly by real Agent/UI loader (no wrapper keys)
    const loadedOverrides = loadChapterRuleOverridesMapSync(templateDir);
    expect(Object.keys(loadedOverrides).sort()).toEqual(['ch03', 'sp01']);
    expect(loadedOverrides).toMatchObject({
      ch03: {
        distributionPolicy: { distributionMode: 'public_platform' },
        povMode: 'third_person_single',
        pinnedCardIds: [
          'char-rice-shower',
          'char-mihono-bourbon',
          'char-hoshino-aoi',
          'loc-belltower',
        ],
        pinnedPromiseIds: ['prom-belltower-2350-alliance', 'prom-blue-rose-bookmark'],
      },
      sp01: {
        distributionPolicy: {
          distributionMode: 'internal_unlocked',
          canonMemoryPolicy: 'facts_only_sanitized',
        },
        pinnedCardIds: ['char-rice-shower', 'loc-greenhouse', 'prop-folded-ribbon'],
        pinnedPromiseIds: ['prom-blue-rose-bookmark'],
      },
    });

    // Upgraded authorial fields: taste profile, commitment revisions, emotion/growth curves, 6 info_release modes
    const taste = doc.creative_brief?.author_taste_profile;
    expect(taste?.writingOrientation).toBe('living_human_default');
    expect(taste?.obsessions?.length).toBeGreaterThanOrEqual(3);
    expect(taste?.structuredTaboos?.length).toBeGreaterThanOrEqual(2);
    expect(doc.creative_brief?.commitment_revisions?.length).toBeGreaterThanOrEqual(2);
    expect(doc.emotion_curve?.points?.length).toBe(10);
    expect(doc.growth_curve?.length).toBe(4);
    const infoModes = new Set((doc.info_release_map?.entries ?? []).map((e) => e.directive?.mode));
    expect([...infoModes].sort().join(',')).toBe(
      'method_foreseen,omniscient_coincidence,protagonist_advantage,reveal_first,subjective_mislead,sustain_unknown',
    );
    const exemplars = readJson('settings/style-exemplars.json') as {
      schemaVersion: number;
      ratingScope: string;
      exemplars: unknown[];
    };
    expect(exemplars).toMatchObject({ schemaVersion: 1, ratingScope: 'general' });
    expect(exemplars.exemplars.length).toBe(3);
    const conflicts = readJson('.closure/atlas-sync-conflicts.json') as {
      schemaVersion: number;
      items: Array<{ projectId: string }>;
    };
    expect(conflicts.schemaVersion).toBe(1);
    expect(conflicts.items.length).toBe(2);
    expect(conflicts.items.every((i) => i.projectId === SHOWCASE_SANDBOX_PROJECT_ID)).toBe(true);

    // Setting chronicle uses valid LOCKED comment fence + AUTHOR_ONLY syntax recognized by section-lock engine
    const chronicleMd = readText('settings/st-trecent-campus-chronicle.md');
    expect(chronicleMd).not.toContain('@lock:');
    const lockSegs = parseSettingMdLockedSegments(chronicleMd).segments;
    expect(lockSegs.map((s) => s.kind)).toEqual([
      'comment_fence',
      'comment_fence',
      'inline_author_only',
    ]);
    expect(lockSegs[0]?.rawText).toContain('canon-19yr');
    expect(lockSegs[1]?.rawText).toContain('canon-finale');
    expect(lockSegs[2]?.rawText).toContain('<!-- AUTHOR_ONLY -->');
  });

  it('mounts sandbox with template fingerprint upgrade, B4/B5 SQLite seeds, zero projects rows, 3 git milestones, and full SQLite cleanup on close', async () => {
    const templateDir = resolveShowcaseTemplateDir();
    const opened = await prepareShowcaseSandbox({ userDataDir: testState.userDataDir });
    expect(opened.projectId).toBe('00000');
    expect(opened.id).toBe('work-showcase-rice-shower');
    expect(opened.name).toBe('魔法少女米浴');
    expect(opened.isSandboxShowcase).toBe(true);
    expect(opened.replay).not.toBeNull();

    // Verify template stamp & recursive template files copied
    const stampPath = path.join(opened.path, SHOWCASE_TEMPLATE_STAMP_REL);
    expect(fs.existsSync(stampPath)).toBe(true);
    expect(fs.existsSync(path.join(opened.path, '.closure/setting/card-schema.yaml'))).toBe(true);
    expect(fs.existsSync(path.join(opened.path, '.closure/showcase-world-seed.json'))).toBe(true);
    expect(fs.existsSync(path.join(opened.path, 'assets/images/cover.webp'))).toBe(true);
    expect(fs.existsSync(path.join(opened.path, 'assets/images/visual-style-packs.json'))).toBe(
      true,
    );
    const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as { fingerprint: string };
    expect(stamp.fingerprint).toBe(computeShowcaseTemplateFingerprint(templateDir));

    // Verify zero rebuild loop when template has NOT changed
    const reuseMarker = path.join(opened.path, '.reuse-marker');
    fs.writeFileSync(reuseMarker, 'keep', 'utf8');
    await prepareShowcaseSandbox({ userDataDir: testState.userDataDir });
    expect(fs.existsSync(reuseMarker)).toBe(true);

    // Verify zero SQLite rows in `projects` table even after seeding WorldSim V2 / CustomTables / VisualAssets
    const db = getDb();
    expect(listProjects()).toEqual([]);
    touchProject({ localFingerprint: opened.path });
    const ensured = ensureProject({
      projectId: '00000',
      name: opened.name,
      type: 'novel',
      localFingerprint: opened.path,
      path: opened.path,
    });
    expect(ensured.projectId).toBe('00000');
    expect(listProjects()).toEqual([]);
    const rowCount = db.prepare('SELECT COUNT(*) AS cnt FROM projects').get() as { cnt: number };
    expect(rowCount.cnt).toBe(0);

    // Verify B4 + B5 read-only SQLite seeds are active while sandbox is open
    expect(listCustomWorldTables(SHOWCASE_SANDBOX_PROJECT_ID).map((t) => t.tableId)).toContain(
      'tbl-st-trecent-mist-sync',
    );
    expect(listFactionWorldClocks(SHOWCASE_SANDBOX_PROJECT_ID).length).toBe(2);
    expect(listActorAgendaClocks(SHOWCASE_SANDBOX_PROJECT_ID).length).toBe(2);
    expect(listCausalRipples(SHOWCASE_SANDBOX_PROJECT_ID).length).toBe(2);
    const simEdgeRows = db
      .prepare('SELECT COUNT(*) AS cnt FROM closure_world_sim_edge WHERE project_id = ?')
      .get(SHOWCASE_SANDBOX_PROJECT_ID) as { cnt: number };
    expect(simEdgeRows.cnt).toBe(4);
    const bundledVisuals = listVisualAssets(SHOWCASE_SANDBOX_PROJECT_ID);
    expect(bundledVisuals.length).toBe(6);
    expect(
      bundledVisuals.every(
        (v) => v.metadataSource === 'recipe' && typeof v.seed === 'number' && v.promptFingerprint,
      ),
    ).toBe(true);
    expect(listAllVisualAssetUses(SHOWCASE_SANDBOX_PROJECT_ID).length).toBeGreaterThanOrEqual(6);

    // Verify P1 readonly material & decon seeds are injected with dynamic hashes & zero cost
    const matRow = db
      .prepare(
        'SELECT material_id, rating_scope, status, content_hash, source_byte_hash FROM closure_material WHERE project_id = ?',
      )
      .get(SHOWCASE_SANDBOX_PROJECT_ID) as
      | {
          material_id: string;
          rating_scope: string;
          status: string;
          content_hash: string;
          source_byte_hash: string;
        }
      | undefined;
    expect(matRow?.material_id).toBe('mat-ad8ce72ad797');
    expect(matRow?.rating_scope).toBe('general');
    expect(matRow?.status).toBe('ready');
    expect(matRow?.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(matRow?.source_byte_hash).toMatch(/^sha256:[0-9a-f]{64}$/);

    const deconJobRow = db
      .prepare(
        'SELECT job_id, status, cost_json, error FROM closure_decon_job WHERE material_ref LIKE ?',
      )
      .get('project:00000:%') as
      | { job_id: string; status: string; cost_json: string; error: string | null }
      | undefined;
    expect(deconJobRow?.job_id).toBe('decon-1d6321f9fbf3');
    expect(deconJobRow?.status).toBe('done');
    expect(deconJobRow?.error).toBeNull();
    expect(
      (JSON.parse(deconJobRow!.cost_json) as { calls: number; totalTokens: number }).calls,
    ).toBe(0);
    for (const [childTable, minCount] of [
      ['closure_decon_pass_state', 10],
      ['closure_decon_dictionary', 1],
      ['closure_decon_entity', 5],
      ['closure_canon_entry', 6],
      ['closure_decon_product', 7],
      ['closure_decon_report', 2],
      ['closure_decon_review', 3],
    ] as const) {
      const cnt =
        childTable === 'closure_decon_dictionary' || childTable === 'closure_decon_entity'
          ? (
              db
                .prepare(`SELECT COUNT(*) AS cnt FROM ${childTable} WHERE material_ref LIKE ?`)
                .get('project:00000:%') as { cnt: number }
            ).cnt
          : (
              db
                .prepare(`SELECT COUNT(*) AS cnt FROM ${childTable} WHERE job_id = ?`)
                .get('decon-1d6321f9fbf3') as { cnt: number }
            ).cnt;
      expect(cnt, `expected seeded rows in ${childTable}`).toBeGreaterThanOrEqual(minCount);
    }

    // Ephemeral lookups succeed across slash/case variations
    expect(getProjectById('00000')?.name).toBe('魔法少女米浴');
    const altSlashPath = opened.path.replace(/\\/g, '/');
    expect(getProject(altSlashPath)?.projectId).toBe('00000');

    // Source observer & workspace admission work natively on the sandbox
    const workIdentity = resolveProjectWorkIdentity(opened.path);
    expect(workIdentity).toEqual({
      ok: true,
      identity: {
        namespace: 'project',
        workId: 'work-showcase-rice-shower',
        registryId: '00000',
      },
    });
    const admission = await admitRegisteredProjectIdentity(opened.path);
    expect(admission.kind).toBe('existing');

    // Verify 3 real isomorphic-git commits & word-level prose diff between v2 and v3
    const commits = await git.log({ fs, dir: opened.path, ref: 'main', depth: 10 });
    expect(commits.length).toBe(3);
    expect(commits.map((c) => c.commit.message.trim())).toEqual([
      'v3: 第三章旧钟楼修订稿',
      'v2: 前两章定稿与 SP 温室番外挂载',
      'v1: 立项与世界观起盘',
    ]);
    const tags = await git.listTags({ fs, dir: opened.path });
    expect(tags.sort()).toEqual(['v1', 'v2', 'v3']);

    const v2Blob = await git.readBlob({
      fs,
      dir: opened.path,
      oid: commits[1].oid,
      filepath: 'chapters/ch03.md',
    });
    const v3Blob = await git.readBlob({
      fs,
      dir: opened.path,
      oid: commits[0].oid,
      filepath: 'chapters/ch03.md',
    });
    const v2Text = Buffer.from(v2Blob.blob).toString('utf8');
    const v3Text = Buffer.from(v3Blob.blob).toString('utf8');
    expect(v2Text).not.toBe(v3Text);
    expect(v2Text).toContain('分针尖端挂着一点残留的霜迹');
    expect(v3Text).toContain('分针尖端凝着一层极薄的白霜');

    // Verify automatic seamless rebuild when bundled template fingerprint changes (app upgrade)
    const upgradedTemplateDir = path.join(rootTempDir, 'upgraded-template');
    fs.cpSync(templateDir, upgradedTemplateDir, { recursive: true });
    const upgradedReplayPath = path.join(upgradedTemplateDir, '.closure/showcase-replay.json');
    const upgradedReplay = JSON.parse(fs.readFileSync(upgradedReplayPath, 'utf8')) as Record<
      string,
      unknown
    >;
    upgradedReplay.upgradeMarker = 'v2-template-fingerprint-check';
    fs.writeFileSync(upgradedReplayPath, JSON.stringify(upgradedReplay, null, 2), 'utf8');

    const upgradedOpen = await prepareShowcaseSandbox({
      userDataDir: testState.userDataDir,
      templateDir: upgradedTemplateDir,
    });
    expect(fs.existsSync(reuseMarker)).toBe(false);
    expect(upgradedOpen.replay?.upgradeMarker).toBe('v2-template-fingerprint-check');
    const refreshedStamp = JSON.parse(fs.readFileSync(stampPath, 'utf8')) as {
      fingerprint: string;
    };
    expect(refreshedStamp.fingerprint).toBe(
      computeShowcaseTemplateFingerprint(upgradedTemplateDir),
    );

    // Mutate sandbox & verify idempotent reset restores pristine content + git log
    const ch03Path = path.join(opened.path, 'chapters/ch03.md');
    const scratchPath = path.join(opened.path, 'user-scratch.txt');
    fs.writeFileSync(ch03Path, '# 临时涂改草稿\n', 'utf8');
    fs.writeFileSync(scratchPath, 'temporary note', 'utf8');

    const resetResult = await prepareShowcaseSandbox({
      userDataDir: testState.userDataDir,
      reset: true,
    });
    expect(resetResult.path).toBe(opened.path);
    expect(fs.existsSync(scratchPath)).toBe(false);
    expect(fs.readFileSync(ch03Path, 'utf8')).toBe(v3Text);

    // Close clears ephemeral registration AND purges all global SQLite 00000 rows cleanly
    await closeShowcaseSandbox({ userDataDir: testState.userDataDir });
    expect(getProjectById('00000')).toBeUndefined();
    expect(getProject(opened.path)).toBeUndefined();
    expect(listCustomWorldTables(SHOWCASE_SANDBOX_PROJECT_ID)).toEqual([]);
    expect(listFactionWorldClocks(SHOWCASE_SANDBOX_PROJECT_ID)).toEqual([]);
    expect(listActorAgendaClocks(SHOWCASE_SANDBOX_PROJECT_ID)).toEqual([]);
    expect(listCausalRipples(SHOWCASE_SANDBOX_PROJECT_ID)).toEqual([]);
    expect(listVisualAssets(SHOWCASE_SANDBOX_PROJECT_ID)).toEqual([]);
    expect(listAllVisualAssetUses(SHOWCASE_SANDBOX_PROJECT_ID)).toEqual([]);
    for (const table of [
      'closure_world_sim_edge',
      'closure_world_sim_clock',
      'closure_world_sim_ripple',
      'closure_world_sim_tick',
      'closure_visual_assets',
      'closure_visual_derivations',
      'closure_visual_asset_uses',
    ] as const) {
      const cnt = (
        db.prepare(`SELECT COUNT(*) AS cnt FROM ${table} WHERE project_id = ?`).get('00000') as {
          cnt: number;
        }
      ).cnt;
      expect(cnt, `expected ${table} purged for 00000`).toBe(0);
    }
    for (const matTable of [
      'closure_material',
      'closure_decon_job',
      'closure_decon_facts',
      'closure_decon_entity',
      'closure_decon_dictionary',
    ] as const) {
      const col = matTable === 'closure_material' ? 'project_id' : 'material_ref';
      const param = matTable === 'closure_material' ? '00000' : 'project:00000:%';
      const op = matTable === 'closure_material' ? '=' : 'LIKE';
      const cnt = (
        db.prepare(`SELECT COUNT(*) AS cnt FROM ${matTable} WHERE ${col} ${op} ?`).get(param) as {
          cnt: number;
        }
      ).cnt;
      expect(cnt, `expected ${matTable} purged for 00000`).toBe(0);
    }
    for (const childTable of [
      'closure_decon_pass_state',
      'closure_canon_entry',
      'closure_decon_product',
      'closure_decon_report',
      'closure_decon_review',
    ] as const) {
      const cnt = (
        db
          .prepare(`SELECT COUNT(*) AS cnt FROM ${childTable} WHERE job_id = ?`)
          .get('decon-1d6321f9fbf3') as { cnt: number }
      ).cnt;
      expect(cnt, `expected orphan child rows purged from ${childTable}`).toBe(0);
    }
    const finalProjectRows = db.prepare('SELECT COUNT(*) AS cnt FROM projects').get() as {
      cnt: number;
    };
    expect(finalProjectRows.cnt).toBe(0);
  });

  it('blocks visualDirectorIpc write operations for showcase projectId 00000 while allowing read-only queries', async () => {
    const opened = await prepareShowcaseSandbox({ userDataDir: testState.userDataDir });
    const disposeVisualIpc = registerVisualDirectorIpc({
      profileDir: testState.userDataDir,
      executeVisualPipelineItem: null,
    });
    try {
      const getHandler = (channel: string) => {
        const entry = ipcHandle.mock.calls.find(([name]) => name === channel);
        if (!entry) throw new Error(`Missing visual IPC channel ${channel}`);
        return entry[1] as (_event: unknown, payload?: unknown) => Promise<unknown> | unknown;
      };

      const mainFrame = { isDestroyed: () => false };
      const subFrame = { isDestroyed: () => false };
      const trustedEvent = {
        sender: { id: 1, isDestroyed: () => false, mainFrame },
        senderFrame: mainFrame,
      };
      const subframeEvent = {
        sender: { id: 1, isDestroyed: () => false, mainFrame },
        senderFrame: subFrame,
      };

      await expect(
        getHandler(VISUAL_STUDIO_IPC_CHANNELS.assetsList)(subframeEvent, {
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        }),
      ).rejects.toThrow('native IPC: untrusted-frame');

      // Read-only listing works for 00000
      const listRes = (await getHandler(VISUAL_STUDIO_IPC_CHANNELS.assetsList)(trustedEvent, {
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      })) as { assets: unknown[] };
      expect(listRes.assets.length).toBe(6);

      // Read-only Visual Director seeded plan is loaded purely in memory with zero LLM tokens & zero Anlas
      const directorRes = await getHandler(VISUAL_STUDIO_IPC_CHANNELS.directorGetPlan)(
        trustedEvent,
        { projectId: SHOWCASE_SANDBOX_PROJECT_ID, projectDir: opened.path },
      );
      expect(directorRes).toMatchObject({
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        policy: 'auto_propose',
        cadencePreset: 'illustrated_light_novel',
        plan: {
          planId: 'vplan-showcase-rice-shower-001',
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
          llmTokensConsumed: 0,
          totalEstimatedAnlas: 0,
          paidCandidateCount: 0,
        },
      });
      expect((directorRes as { plan: { candidates: unknown[] } }).plan.candidates.length).toBe(3);

      // Consecutive second call must return identical policy, cadencePreset, and plan
      const directorResSecond = await getHandler(VISUAL_STUDIO_IPC_CHANNELS.directorGetPlan)(
        trustedEvent,
        {
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
          projectDir: opened.path,
        },
      );
      expect(directorResSecond).toEqual(directorRes);

      const packsRes = (await getHandler(VISUAL_STUDIO_IPC_CHANNELS.stylePackList)(trustedEvent, {
        projectDir: opened.path,
      })) as { projectPacks: unknown[] };
      expect(packsRes.projectPacks.length).toBe(1);

      // Pure in-memory manuscript visual export (visual-export:build-bundle) is read-only and allowed on 00000
      const bundleRes = (await getHandler(VISUAL_STUDIO_IPC_CHANNELS.exportVisualBundle)(
        trustedEvent,
        {
          projectPath: opened.path,
          format: 'txt',
          title: '魔法少女米浴',
          chapters: [{ id: 'ch-001', title: '第一章', body: '示范书纯内存导出验证。', order: 0 }],
        },
      )) as { ok: boolean; format: string; text?: string };
      expect(bundleRes.ok).toBe(true);
      expect(bundleRes.format).toBe('txt');
      expect(bundleRes.text).toContain('示范书纯内存导出验证');

      // Write operations for 00000 are rejected with sandbox read-only guard
      await expect(
        getHandler(VISUAL_STUDIO_IPC_CHANNELS.assetImport)(trustedEvent, {
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
          relativePath: 'assets/images/test.png',
        }),
      ).rejects.toThrow('showcase-sandbox-readonly');

      await expect(
        getHandler(VISUAL_STUDIO_IPC_CHANNELS.operationPropose)(trustedEvent, {
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        }),
      ).rejects.toThrow('showcase-sandbox-readonly');

      await expect(
        getHandler(VISUAL_STUDIO_IPC_CHANNELS.stylePackSave)(trustedEvent, {
          projectDir: opened.path,
          pack: { projectId: SHOWCASE_SANDBOX_PROJECT_ID },
        }),
      ).rejects.toThrow('showcase-sandbox-readonly');

      await expect(
        getHandler(VISUAL_STUDIO_IPC_CHANNELS.directorSetPolicy)(trustedEvent, {
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
          policy: 'manual_only',
        }),
      ).rejects.toThrow('showcase-sandbox-readonly');

      // Resetting showcase sandbox with updated template must clear cachedPlans & directorEngines
      const templateDir = resolveShowcaseTemplateDir();
      const updatedTemplateDir = path.join(rootTempDir, 'director-reset-template');
      fs.cpSync(templateDir, updatedTemplateDir, { recursive: true });
      const updatedSeedPath = path.join(
        updatedTemplateDir,
        '.closure',
        'showcase-visual-director-seed.json',
      );
      const updatedSeed = JSON.parse(fs.readFileSync(updatedSeedPath, 'utf8')) as {
        policy: string;
        cadencePreset: string;
        plan: { planId: string; policy: string; cadencePreset: string };
      };
      updatedSeed.policy = 'manual_only';
      updatedSeed.cadencePreset = 'milestone_cg_only';
      updatedSeed.plan.planId = 'vplan-showcase-rice-shower-002';
      updatedSeed.plan.policy = 'manual_only';
      updatedSeed.plan.cadencePreset = 'milestone_cg_only';
      fs.writeFileSync(updatedSeedPath, JSON.stringify(updatedSeed, null, 2), 'utf8');

      await prepareShowcaseSandbox({
        userDataDir: testState.userDataDir,
        templateDir: updatedTemplateDir,
        reset: true,
      });
      const afterResetRes = (await getHandler(VISUAL_STUDIO_IPC_CHANNELS.directorGetPlan)(
        trustedEvent,
        {
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
          projectDir: opened.path,
        },
      )) as { policy: string; cadencePreset: string; plan: { planId: string } | null };
      expect(afterResetRes.policy).toBe('manual_only');
      expect(afterResetRes.cadencePreset).toBe('milestone_cg_only');
      expect(afterResetRes.plan?.planId).toBe('vplan-showcase-rice-shower-002');

      // Closing showcase sandbox clears memory caches and refuses seed load on inactive 00000 paths
      await closeShowcaseSandbox({ userDataDir: testState.userDataDir, removeFiles: false });
      const rogueShowcaseDir = path.join(
        rootTempDir,
        'rogue',
        'showcase-sandbox',
        'magical-girl-rice-shower',
      );
      fs.mkdirSync(path.join(rogueShowcaseDir, '.closure'), { recursive: true });
      fs.copyFileSync(
        updatedSeedPath,
        path.join(rogueShowcaseDir, '.closure', 'showcase-visual-director-seed.json'),
      );
      const afterCloseRes = (await getHandler(VISUAL_STUDIO_IPC_CHANNELS.directorGetPlan)(
        trustedEvent,
        {
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
          projectDir: rogueShowcaseDir,
        },
      )) as { policy: string; cadencePreset: string; plan: unknown };
      expect(afterCloseRes.plan).toBeNull();
      expect(afterCloseRes.cadencePreset).toBe('balanced_webnovel');
    } finally {
      disposeVisualIpc();
    }
  });

  it('hardens loadShowcaseDirectorSeed and seedShowcaseMaterialAndDecon against path mismatch, non-zero billing, cyclic DAG, traversal, non-regular files, and partial commits', async () => {
    // 1. Inactive sandbox must return null
    expect(loadShowcaseDirectorSeed({ projectId: SHOWCASE_SANDBOX_PROJECT_ID })).toBeNull();

    const opened = await prepareShowcaseSandbox({ userDataDir: testState.userDataDir });
    const seedPath = path.join(opened.path, '.closure', 'showcase-visual-director-seed.json');
    const validSeedRaw = fs.readFileSync(seedPath, 'utf8');

    // Mismatched projectDir is rejected even when 00000 is active
    expect(
      loadShowcaseDirectorSeed({
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        projectDir: path.join(rootTempDir, 'other-dir'),
      }),
    ).toBeNull();

    // Non-zero Anlas or paidCandidateCount is rejected
    const paidSeed = JSON.parse(validSeedRaw) as {
      plan: { totalEstimatedAnlas: number; paidCandidateCount: number };
    };
    paidSeed.plan.totalEstimatedAnlas = 5;
    paidSeed.plan.paidCandidateCount = 1;
    fs.writeFileSync(seedPath, JSON.stringify(paidSeed), 'utf8');
    expect(loadShowcaseDirectorSeed({ projectDir: opened.path })).toBeNull();

    // Cyclic DAG is rejected by validateVisualProductionDag
    const cyclicSeed = JSON.parse(validSeedRaw) as {
      plan: { candidates: Array<{ candidateId: string; dependsOnCandidateIds: string[] }> };
    };
    cyclicSeed.plan.candidates[0]!.dependsOnCandidateIds = [
      cyclicSeed.plan.candidates[1]!.candidateId,
    ];
    fs.writeFileSync(seedPath, JSON.stringify(cyclicSeed), 'utf8');
    expect(loadShowcaseDirectorSeed({ projectDir: opened.path })).toBeNull();

    // Non-regular directory (or symlink when permitted) at seedPath is rejected
    fs.rmSync(seedPath, { force: true });
    fs.mkdirSync(seedPath);
    expect(loadShowcaseDirectorSeed({ projectDir: opened.path })).toBeNull();
    fs.rmSync(seedPath, { recursive: true, force: true });
    const outsideTarget = path.join(rootTempDir, 'outside-director-seed.json');
    fs.writeFileSync(outsideTarget, validSeedRaw, 'utf8');
    try {
      fs.symlinkSync(outsideTarget, seedPath);
      expect(loadShowcaseDirectorSeed({ projectDir: opened.path })).toBeNull();
      fs.rmSync(seedPath, { force: true });
    } catch {
      // Symlink creation may require elevated privilege on Windows; directory check above still covers lstat gate.
    }
    fs.writeFileSync(seedPath, validSeedRaw, 'utf8');
    expect(loadShowcaseDirectorSeed({ projectDir: opened.path })?.plan.planId).toBe(
      'vplan-showcase-rice-shower-001',
    );

    // 2. Deleting newly required material/seed files triggers self-healing rebuild
    const requiredMaterial = path.join(opened.path, 'materials/st-trecent-folklore-excerpt.md');
    fs.rmSync(requiredMaterial, { force: true });
    await prepareShowcaseSandbox({ userDataDir: testState.userDataDir, reset: false });
    expect(fs.existsSync(requiredMaterial)).toBe(true);

    // 3. seedShowcaseMaterialAndDecon rejects traversal paths & preserves single-transaction atomicity
    const db = getDb();
    const isolatedSandbox = path.join(rootTempDir, 'isolated-material-seed-test');
    fs.cpSync(opened.path, isolatedSandbox, { recursive: true });
    const matSeedPath = path.join(
      isolatedSandbox,
      '.closure',
      'showcase-materials-decon-seed.json',
    );
    const validMatSeedRaw = fs.readFileSync(matSeedPath, 'utf8');

    purgeShowcaseGlobalSqliteData();
    const outsideMd = path.join(rootTempDir, 'outside-secret.md');
    fs.writeFileSync(outsideMd, 'outside secret', 'utf8');
    const traversalSeed = JSON.parse(validMatSeedRaw) as { material: { sourcePath: string } };
    traversalSeed.material.sourcePath = '../outside-secret.md';
    fs.writeFileSync(matSeedPath, JSON.stringify(traversalSeed), 'utf8');
    seedShowcaseMaterialAndDecon(isolatedSandbox);
    expect(
      (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM closure_material WHERE project_id = ?')
          .get(SHOWCASE_SANDBOX_PROJECT_ID) as { cnt: number }
      ).cnt,
    ).toBe(0);

    // Invalid decon product inside seed must roll back closure_material + closure_decon_job atomically
    const brokenProductSeed = JSON.parse(validMatSeedRaw) as {
      deconJob: { products: Array<{ pass: string; unit: string; payload: unknown }> };
    };
    brokenProductSeed.deconJob.products[0]!.payload = { invalid: true };
    fs.writeFileSync(matSeedPath, JSON.stringify(brokenProductSeed), 'utf8');
    seedShowcaseMaterialAndDecon(isolatedSandbox);
    expect(
      (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM closure_material WHERE project_id = ?')
          .get(SHOWCASE_SANDBOX_PROJECT_ID) as { cnt: number }
      ).cnt,
    ).toBe(0);
    expect(
      (
        db
          .prepare('SELECT COUNT(*) AS cnt FROM closure_decon_job WHERE material_ref LIKE ?')
          .get('project:00000:%') as { cnt: number }
      ).cnt,
    ).toBe(0);
  });

  it('enforces requireCurrentMainFrame on all onboarding showcase IPC channels', async () => {
    registerShowcaseSandboxIpc({ userDataDir: testState.userDataDir });
    const getHandler = (channel: string) => {
      const entry = ipcHandle.mock.calls.find(([name]) => name === channel);
      if (!entry) throw new Error(`Missing IPC channel ${channel}`);
      return entry[1] as (event: unknown) => Promise<unknown>;
    };

    const openHandler = getHandler('onboarding:open-showcase-sandbox');
    const resetHandler = getHandler('onboarding:reset-showcase-sandbox');
    const closeHandler = getHandler('onboarding:close-showcase-sandbox');

    await expect(openHandler({})).rejects.toThrow('native IPC: untrusted-frame');
    await expect(resetHandler({})).rejects.toThrow('native IPC: untrusted-frame');
    await expect(closeHandler({})).rejects.toThrow('native IPC: untrusted-frame');

    const mainFrame = {};
    const trustedEvent = {
      sender: {
        isDestroyed: () => false,
        mainFrame,
      },
      senderFrame: mainFrame,
    };

    const opened = (await openHandler(trustedEvent)) as {
      projectId: string;
      isSandboxShowcase: boolean;
    };
    expect(opened.projectId).toBe('00000');
    expect(opened.isSandboxShowcase).toBe(true);

    const closed = (await closeHandler(trustedEvent)) as { ok: boolean };
    expect(closed.ok).toBe(true);
  });

  it('resolves showcase relative cover_image to absolute path while preserving portable project.yaml and blocking path traversal', async () => {
    const opened = await prepareShowcaseSandbox({ userDataDir: testState.userDataDir });
    const expectedCover = path.resolve(opened.path, 'assets/images/cover.webp');
    expect(opened.coverImage).toBe(expectedCover);
    expect(fs.existsSync(expectedCover)).toBe(true);
    expect(getProjectById(SHOWCASE_SANDBOX_PROJECT_ID)?.coverImage).toBe(expectedCover);

    const { document } = loadProjectWithQuarantine(opened.path);
    expect(document?.meta.cover_image).toBe('assets/images/cover.webp');
    const legacy = projectMetaToLegacyShape(document!.meta as Record<string, unknown>, opened.path);
    expect(legacy.coverImage).toBe(expectedCover);

    // Fail-closed on traversal outside project directory
    expect(resolveProjectCoverImage('../outside.webp', opened.path)).toBeUndefined();
    expect(resolveProjectCoverImage('../../etc/passwd', opened.path)).toBeUndefined();
  });

  it('returns 6 grouped showcase assets via asset:list (no ungrouped items), enforces 00000 readonly guards on asset/world/imageStudio IPCs, and purges project_assets cleanly', async () => {
    const opened = await prepareShowcaseSandbox({ userDataDir: testState.userDataDir });

    const db = getDb();
    expect((db.prepare('SELECT COUNT(*) AS cnt FROM projects').get() as { cnt: number }).cnt).toBe(
      0,
    );

    // Register IPC handlers and assert fail-closed guards on 00000
    registerAssetIpc();
    registerWorldCustomTablesIpc();
    registerImageStudioIpc();

    const getHandler = (channel: string) => {
      const entry = ipcHandle.mock.calls.find(([name]) => name === channel);
      if (!entry) throw new Error(`Missing IPC channel ${channel}`);
      return entry[1] as (...args: unknown[]) => Promise<unknown>;
    };

    const worldMainFrame = { isDestroyed: () => false };
    const worldMainEvent = {
      sender: { id: 1, isDestroyed: () => false, mainFrame: worldMainFrame },
      senderFrame: worldMainFrame,
    };

    // assetIpc: read-only list returns 6 grouped showcase assets (4 角色 / 1 场景 / 1 封面, 0 ungrouped) without inserting into `projects`
    const listed = (await getHandler('asset:list')(
      worldMainEvent,
      SHOWCASE_SANDBOX_PROJECT_ID,
    )) as Array<{
      assetId: string;
      assetName: string;
      assetGroup: string;
      relativePath: string;
    }>;
    expect(listed.length).toBe(6);
    expect(listed.every((a) => a.assetGroup.trim().length > 0)).toBe(true);
    expect(listed.filter((a) => a.assetGroup === '角色').length).toBe(4);
    expect(listed.filter((a) => a.assetGroup === '场景').length).toBe(1);
    expect(listed.filter((a) => a.assetGroup === '封面').length).toBe(1);
    expect(listed.map((a) => a.relativePath).sort()).toEqual([
      'assets/images/avatar-aoi.webp',
      'assets/images/avatar-bourbon.webp',
      'assets/images/avatar-rice.webp',
      'assets/images/avatar-stardust.webp',
      'assets/images/campus-map.webp',
      'assets/images/cover.webp',
    ]);
    await expect(
      getHandler('asset:upsert')(worldMainEvent, {
        assetId: 'hack-asset',
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        assetType: 'image',
        assetName: 'hack',
        relativePath: 'assets/images/hack.png',
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');
    await expect(
      getHandler('asset:update')(
        worldMainEvent,
        SHOWCASE_SANDBOX_PROJECT_ID,
        'visual-cover-work-showcase-rice-shower',
        { assetName: 'mutated' },
      ),
    ).rejects.toThrow('showcase-sandbox-readonly');
    await expect(
      getHandler('asset:delete')(
        worldMainEvent,
        SHOWCASE_SANDBOX_PROJECT_ID,
        'visual-cover-work-showcase-rice-shower',
      ),
    ).rejects.toThrow('showcase-sandbox-readonly');
    await expect(
      getHandler('asset:import-files')(worldMainEvent, opened.path, SHOWCASE_SANDBOX_PROJECT_ID),
    ).rejects.toThrow('showcase-sandbox-readonly');
    // worldIpc: custom-tables-list works; upsert/mutate/delete throw showcase-sandbox-readonly
    const tablesRes = (await getHandler('world:custom-tables-list')(worldMainEvent, {
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
    })) as {
      tables: Array<{ tableId: string }>;
    };
    expect(tablesRes.tables.length).toBeGreaterThanOrEqual(1);
    await expect(
      getHandler('world:custom-table-upsert')(worldMainEvent, {
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        schema: {
          tableId: 'tbl-hack',
          name: 'Hack',
          category: 'rule_tracker',
          mode: 'multi_row',
          columns: [{ key: 'col_1', label: 'A', type: 'text' }],
        },
        rows: [],
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');
    await expect(
      getHandler('world:custom-table-mutate')(worldMainEvent, {
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        tableId: tablesRes.tables[0]!.tableId,
        op: { op: 'set', rowKey: 'obj-belltower', column: 'mist_reading', value: 99 },
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');
    await expect(
      getHandler('world:custom-table-delete')(worldMainEvent, {
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        tableId: tablesRes.tables[0]!.tableId,
      }),
    ).rejects.toThrow('showcase-sandbox-readonly');

    // imageStudioIpc: LLM global commands and mutating/generation actions return showcase-sandbox-readonly
    const mainFrame = {};
    const trustedEvent = {
      sender: { id: 9001, isDestroyed: () => false, mainFrame, once: vi.fn() },
      senderFrame: mainFrame,
    };
    const studioHandler = getHandler(IMAGE_STUDIO_CHANNEL);
    const transformRes = (await studioHandler(trustedEvent, {
      action: 'global-command',
      projectDir: opened.path,
      name: 'paragraph.transform',
      input: { text: 'hello' },
    })) as { ok: boolean; error?: { message: string } };
    expect(transformRes.ok).toBe(false);
    expect(transformRes.error?.message).toBe('showcase-sandbox-readonly');

    const translateRes = (await studioHandler(trustedEvent, {
      action: 'global-command',
      projectDir: opened.path,
      name: 'dictionary.translate',
      input: { text: 'hello' },
    })) as { ok: boolean; error?: { message: string } };
    expect(translateRes.ok).toBe(false);
    expect(translateRes.error?.message).toBe('showcase-sandbox-readonly');

    const importRes = (await studioHandler(trustedEvent, {
      action: 'import',
      projectDir: opened.path,
      binding: {
        closureProjectId: opened.id,
        hostSessionId: '00000000-0000-4000-8000-000000000001',
        documentId: '00000000-0000-4000-8000-000000000002',
      },
      bytes: new Uint8Array([1, 2, 3]),
      sourceName: 'hack.png',
    })) as { ok: boolean; error?: { message: string } };
    expect(importRes.ok).toBe(false);
    expect(importRes.error?.message).toBe('showcase-sandbox-readonly');

    // Defense-in-depth: purgeShowcaseGlobalSqliteData cleans any residual project_assets row for 00000
    const fkBefore = db.pragma('foreign_keys', { simple: true }) as number;
    db.pragma('foreign_keys = OFF');
    try {
      db.prepare(
        `INSERT INTO project_assets (asset_id, project_id, asset_type, asset_name, asset_group, asset_status, relative_path)
         VALUES ('residual-00000', ?, 'image', 'residual', '角色', 'active', 'assets/images/cover.webp')`,
      ).run(SHOWCASE_SANDBOX_PROJECT_ID);
      expect(listAssets(SHOWCASE_SANDBOX_PROJECT_ID).length).toBe(1);
      purgeShowcaseGlobalSqliteData();
      expect(listAssets(SHOWCASE_SANDBOX_PROJECT_ID)).toEqual([]);
      const assetCount = db
        .prepare('SELECT COUNT(*) AS cnt FROM project_assets WHERE project_id = ?')
        .get(SHOWCASE_SANDBOX_PROJECT_ID) as { cnt: number };
      expect(assetCount.cnt).toBe(0);
    } finally {
      db.pragma(`foreign_keys = ${fkBefore ? 'ON' : 'OFF'}`);
    }

    // Verify main/index.ts wires showcase purge + ephemeral clear + DerivedIndexBus disposal before closeAllDbs() via MainShutdownCoordinator on will-quit
    const mainIndexSource = fs.readFileSync(path.resolve(__dirname, '../main/index.ts'), 'utf8');
    expect(mainIndexSource).toContain('createMainShutdownCoordinator');
    expect(mainIndexSource).toContain('disposeDerivedIndexBus');
    expect(mainIndexSource).toContain('purgeShowcaseGlobalSqliteData');
    expect(mainIndexSource).toContain('clearEphemeralShowcaseProject');
    expect(mainIndexSource).toContain('closeRegistryDb:');
    expect(mainIndexSource).toContain('closeAllDbs');
  });

  it('verifies 00000 Atlas base map reading, non-contested campus ring styling, context facts, and CharacterGraph SQLite avatar fallback in authored & history modes', async () => {
    const opened = await prepareShowcaseSandbox({ userDataDir: testState.userDataDir });

    // 1. Atlas campus-map.jpg managed asset read + non-contested campus ring (no red diagonal hatch)
    const atlasRaw = fs.readFileSync(path.join(opened.path, 'maps/atlas.json'), 'utf8');
    const parsedAtlas = readAtlasDocument(atlasRaw, SHOWCASE_SANDBOX_PROJECT_ID);
    expect(parsedAtlas.status).toBe('ok');
    if (parsedAtlas.status !== 'ok') throw new Error('unexpected atlas failure');
    const campusSpatial = readNarrativeSpatialExtension(
      parsedAtlas.workspace.objects['obj-campus-ring']!.extensions,
    );
    expect(campusSpatial?.controlStatus).toBe('controlled');

    const workIdentity = resolveProjectWorkIdentity(opened.path);
    expect(workIdentity.ok).toBe(true);
    if (!workIdentity.ok) throw new Error('work identity missing');
    const contextFacts = readQualifiedReadContextFacts(opened.path);
    expect(contextFacts?.workId).toBe(workIdentity.identity.workId);
    expect(contextFacts?.episodeOutlines?.length).toBe(10);

    const managedBase = await readManagedAtlasAsset(
      parsedAtlas.workspace,
      {
        projectId: SHOWCASE_SANDBOX_PROJECT_ID,
        workId: workIdentity.identity.workId,
        projectPath: opened.path,
        assertCurrent: () => {},
      },
      'asset-campus-map',
      () => ({ mediaType: 'image/jpeg', width: 800, height: 450 }),
    );
    expect(managedBase.locator.width).toBe(800);
    expect(managedBase.locator.height).toBe(450);
    expect(managedBase.bytes.byteLength).toBe(63567);

    // 2. CharacterGraph avatars: SQLite visual_assets fallback works in BOTH authored & history modes
    const { document } = loadProjectWithQuarantine(opened.path);
    const charCards = (document?.asset_cards ?? []).filter((c) => c.type === 'character');
    expect(charCards.length).toBe(4);
    const graphNodes = charCards.map((card) => ({
      id: `node-${card.id}`,
      assetCardId: card.id,
      label: card.name,
      type: 'character' as const,
      aliases: [],
      status: 'available' as const,
      locked: false,
      qualificationKey: `k-${card.id}`,
    }));
    const studioStub = {
      novelId: document!.meta.id,
      registryId: SHOWCASE_SANDBOX_PROJECT_ID,
      assertCurrent: () => {},
      readState: () => null,
      decodeImage: () => ({ mimeType: 'image/webp' as const, width: 256, height: 256 }),
    };
    const work = {
      signal: new AbortController().signal,
      read<T>(op: () => T): T {
        return op();
      },
    };

    const authoredResult = readCharacterGraphAvatars(
      {
        context: {
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
          mode: 'authored',
          horizonRef: 'h-authored',
          storyTimeRef: 't-authored',
          povRef: 'author',
          sourceRevision: 's1',
          projectionRevision: 'p1',
          semanticRevision: 1,
        },
        projectPath: opened.path,
        workId: document!.meta.id,
        cards: charCards,
      },
      graphNodes,
      studioStub,
      work,
    );
    expect(authoredResult.diagnostics).toEqual([]);
    for (const node of authoredResult.nodes) {
      expect(node.avatar?.assetId).toBeTruthy();
      expect(node.avatar?.relativePath).toMatch(/^assets\/images\/avatar-.*\.webp$/);
    }

    const historyResult = readCharacterGraphAvatars(
      {
        context: {
          projectId: SHOWCASE_SANDBOX_PROJECT_ID,
          mode: 'history',
          horizonRef: 'ep-03',
          storyTimeRef: 'ch03',
          povRef: 'reader',
          sourceRevision: 's1',
          projectionRevision: 'p1',
          semanticRevision: 1,
        },
        projectPath: opened.path,
        workId: document!.meta.id,
        cards: charCards,
        temporal: {
          storyOrdinal: 2,
          chapterId: 'ch03',
          episodeId: 'ep-03',
          orderedEpisodeIds: ['ep-01', 'ep-02', 'ep-03'],
          verifyFilesOnDisk: true,
        },
      },
      graphNodes,
      studioStub,
      work,
    );
    // char-rice-shower has evolutionStages without character-stage-portrait and MUST fall back to character-avatar
    const riceNode = historyResult.nodes.find((n) => n.assetCardId === 'char-rice-shower');
    expect(riceNode?.avatar?.assetId).toBe('visual-avatar-char-rice-shower');
    expect(historyResult.nodes.every((n) => Boolean(n.avatar?.assetId))).toBe(true);
  });

  it('never lazily opens projects.db when purgeShowcaseGlobalSqliteData({ skipIfDbClosed: true }) runs while ephemeral showcase is registered (CR-wave-b-5)', () => {
    closeDb();
    expect(isDbOpen()).toBe(false);

    const nowIso = new Date().toISOString();
    registerEphemeralShowcaseProject({
      projectId: SHOWCASE_SANDBOX_PROJECT_ID,
      name: '魔法少女米浴',
      type: 'novel',
      localFingerprint: path.join(rootTempDir, 'ephemeral-showcase'),
      path: path.join(rootTempDir, 'ephemeral-showcase'),
      lastOpenedAt: nowIso,
      identityBackfillPending: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    expect(getProjectById(SHOWCASE_SANDBOX_PROJECT_ID)).toBeDefined();

    purgeShowcaseGlobalSqliteData({ skipIfDbClosed: true });

    // Must NOT lazily open SQLite, and must clear residual in-memory showcase state
    expect(isDbOpen()).toBe(false);
    expect(fs.existsSync(path.join(testState.homeDir, '.closure', 'projects.db'))).toBe(false);
    expect(getProjectById(SHOWCASE_SANDBOX_PROJECT_ID)).toBeUndefined();
  });
});
