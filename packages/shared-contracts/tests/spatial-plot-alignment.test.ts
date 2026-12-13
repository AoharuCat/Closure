import { describe, expect, it } from 'vitest';
import {
  applyAtlasCommand,
  buildBootstrapAtlasWorkspace,
  checkPhaseSpatialAlignment,
  computeSpatialContinuityIssuesPure,
  groupCustomTableMetricsByLocation,
  isEntityVisibleInViewpoint,
  makeAtlasCommand,
  projectCharactersOnAtlas,
  projectCustomTablesToAtlasLocations,
  syncSpatialFogWithPromisesAndInfoRelease,
  upsertSpatialFogExtension,
  type AtlasWorkspace,
  type Connection,
  type SpatialObject,
} from '../src/atlas';
import type { CustomTableRow, CustomWorldTableDef } from '../src/contracts/world-custom-tables';

function makeTestWorkspace(): AtlasWorkspace {
  const base = buildBootstrapAtlasWorkspace('proj-1', 'author-1', '九州沙盘');
  const region: SpatialObject = {
    objectId: 'reg-east',
    version: 0,
    title: '东域',
    kind: 'region',
    domainId: 'domain-main',
    frameId: 'frame-main',
    geometry: { type: 'point', point: { x: 0, y: 0 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
    extensions: [
      {
        namespace: 'closure:narrative-spatial',
        schemaVersion: 1,
        payload: { mapTierRank: 3, powerCeilingLabel: '元婴圆满' },
      },
    ],
  };
  const cityA: SpatialObject = {
    objectId: 'obj-city-a',
    version: 0,
    title: '寒霜城',
    kind: 'settlement',
    locationId: 'loc-city-a',
    parentObjectId: 'reg-east',
    domainId: 'domain-main',
    frameId: 'frame-main',
    geometry: { type: 'point', point: { x: 10, y: 10 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const passB: SpatialObject = {
    objectId: 'obj-pass-b',
    version: 0,
    title: '霜风关',
    kind: 'landmark',
    parentObjectId: 'reg-east',
    domainId: 'domain-main',
    frameId: 'frame-main',
    geometry: { type: 'point', point: { x: 50, y: 10 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const capitalC: SpatialObject = {
    objectId: 'obj-capital-c',
    version: 0,
    title: '玄京',
    kind: 'settlement',
    locationId: 'loc-capital-c',
    domainId: 'domain-main',
    frameId: 'frame-main',
    geometry: { type: 'point', point: { x: 200, y: 10 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const secretVault: SpatialObject = {
    objectId: 'obj-secret-vault',
    version: 0,
    title: '古宅暗室',
    kind: 'room',
    locationId: 'loc-secret-vault',
    parentObjectId: 'obj-city-a',
    domainId: 'domain-main',
    frameId: 'frame-main',
    geometry: { type: 'point', point: { x: 12, y: 12 } },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
    extensions: [
      {
        namespace: 'closure:spatial-fog',
        schemaVersion: 1,
        payload: {
          defaultVisibility: 'secret_author_only',
          discoveredByCharacterIds: ['char-villain'],
          surfaceFacadeTitle: '废弃储藏间',
          linkedPromiseId: 'prom-secret-vault',
        },
      },
    ],
  };

  const roadAB: Connection = {
    connectionId: 'conn-a-b',
    version: 0,
    from: { objectId: 'obj-city-a' },
    destination: { kind: 'object', objectId: 'obj-pass-b' },
    direction: 'bidirectional',
    passageKind: 'road',
    distance: { value: 45, unit: 'km' },
    condition: { kind: 'constant', value: 'true' },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };
  const roadBC: Connection = {
    connectionId: 'conn-b-c',
    version: 0,
    from: { objectId: 'obj-pass-b' },
    destination: { kind: 'object', objectId: 'obj-capital-c' },
    direction: 'bidirectional',
    passageKind: 'road',
    distance: { value: 180, unit: 'km' },
    condition: { kind: 'constant', value: 'true' },
    sourceRefs: [],
    adoption: 'adopted',
    authored: true,
  };

  const cmd = makeAtlasCommand(
    base,
    {
      operationId: 'op-seed-alignment',
      projectId: 'proj-1',
      actor: { id: 'author-1', kind: 'author' },
    },
    [
      { op: 'put', collection: 'objects', id: region.objectId, value: region },
      { op: 'put', collection: 'objects', id: cityA.objectId, value: cityA },
      { op: 'put', collection: 'objects', id: passB.objectId, value: passB },
      { op: 'put', collection: 'objects', id: capitalC.objectId, value: capitalC },
      { op: 'put', collection: 'objects', id: secretVault.objectId, value: secretVault },
      { op: 'put', collection: 'connections', id: roadAB.connectionId, value: roadAB },
      { op: 'put', collection: 'connections', id: roadBC.connectionId, value: roadBC },
      // Canonical prefixed location binding (Stage 0 extractAtlasBindingTargetId test)
      {
        op: 'put',
        collection: 'bindings',
        id: 'bind-pass-b',
        value: {
          bindingId: 'bind-pass-b',
          version: 0,
          objectId: 'obj-pass-b',
          targetKind: 'location',
          target: {
            authority: 'closure:atlas-target',
            id: 'location:loc-pass-b',
            payload: { kind: 'location', id: 'loc-pass-b' },
          },
          relationKind: 'located-at',
        },
      },
    ],
  );
  return applyAtlasCommand(base, cmd).workspace;
}

describe('spatial-plot-alignment: Phase ceiling, 3-precursor check & StoryUnit expedition', () => {
  it('flags tier jumps and missing 3-precursors as non-blocking warnings, downgraded to info under freeform_override', () => {
    const workspace = makeTestWorkspace();
    const report = checkPhaseSpatialAlignment({
      workspace,
      currentPhaseId: 'ph-1',
      completedChaptersInCurrentPhase: 18,
      phases: [
        {
          id: 'ph-1',
          title: '第一卷：边陲起步',
          estimated_chapters: 20,
          map_location_refs: ['loc-city-a'],
          spatial_anchor: {
            primaryRegionObjectId: 'reg-east',
            mapTierRank: 0,
          },
          story_units: [
            {
              id: 'u-expedition',
              title: '远赴玄京求援',
              spatial_trajectory: {
                originObjectId: 'obj-city-a',
                waypointObjectIds: ['obj-pass-b'],
                destinationObjectId: 'obj-capital-c',
                prerequisiteExpedition: { objectiveKind: 'diplomacy', returnRequired: true },
              },
            },
          ],
        },
        {
          id: 'ph-2',
          title: '第二卷：直入皇城',
          estimated_chapters: 30,
          map_location_refs: ['loc-capital-c'],
          spatial_anchor: {
            primaryRegionObjectId: 'obj-capital-c',
            mapTierRank: 3,
          },
        },
      ],
    });

    expect(report.transitions).toHaveLength(1);
    expect(report.transitions[0]!.mapSwitched).toBe(true);
    expect(report.transitions[0]!.missingPrecursorKinds).toEqual([
      'upper_envoy',
      'ceiling_reached',
      'gateway_or_crisis',
    ]);

    const codes = report.issues.map((i) => i.code);
    expect(codes).toContain('phase-ceiling-mismatch');
    expect(codes).toContain('phase-tier-gap');
    expect(codes).toContain('missing-map-transition-precursors');
    expect(codes).toContain('unit-expedition-span');
    // Never emits blocking 'error'
    expect(report.issues.every((i) => i.severity === 'info' || i.severity === 'warning')).toBe(
      true,
    );

    // Literary freedom: freeform_override downgrades warnings to info
    const exemptedReport = checkPhaseSpatialAlignment({
      workspace,
      phases: [
        {
          id: 'ph-1',
          title: '第一卷：跳切实验',
          map_location_refs: ['loc-city-a'],
          spatial_anchor: {
            primaryRegionObjectId: 'reg-east',
            mapTierRank: 0,
            freeformOverride: { enabled: true, reason: '故意采用双时空骤切结构' },
          },
        },
        {
          id: 'ph-2',
          title: '第二卷：直入皇城',
          map_location_refs: ['loc-capital-c'],
          spatial_anchor: { primaryRegionObjectId: 'obj-capital-c', mapTierRank: 3 },
        },
      ],
    });
    expect(exemptedReport.issues.filter((i) => i.code === 'phase-tier-gap')[0]).toMatchObject({
      severity: 'info',
      exempted: true,
    });
    expect(
      exemptedReport.issues.filter((i) => i.code === 'missing-map-transition-precursors')[0],
    ).toMatchObject({
      severity: 'info',
      exempted: true,
    });
  });
});

describe('spatial-plot-alignment: projectCharactersOnAtlas & 1-hop collision radar', () => {
  it('resolves subject:// & canonical closure:atlas-target bindings and detects 1-hop hostile proximity', () => {
    const workspace = makeTestWorkspace();
    const res = projectCharactersOnAtlas({
      workspace,
      characters: [
        {
          subjectId: 'character:hero',
          sourceCardId: 'card-hero',
          name: '林渊',
          role: 'protagonist',
          locationRef: 'subject://loc-city-a',
          historicalLocationRefs: ['subject://loc-capital-c', 'subject://loc-city-a'],
          storyTime: 10,
        },
        {
          subjectId: 'character:rival',
          sourceCardId: 'card-rival',
          name: '血煞长老',
          role: 'rival',
          // Uses canonical prefixed location binding via extractAtlasBindingTargetId!
          locationRef: 'subject://loc-pass-b',
          storyTime: 10,
        },
        {
          subjectId: 'character:far',
          sourceCardId: 'card-far',
          name: '远方仇敌',
          role: 'rival',
          locationRef: 'loc-capital-c',
        },
      ],
      relations: [
        { fromCharacterId: 'card-hero', toCharacterId: 'card-rival', relationType: '死敌追杀' },
        { fromCharacterId: 'card-hero', toCharacterId: 'card-far', relationType: '仇敌' },
      ],
    });

    expect(res.placements).toHaveLength(3);
    const hero = res.placements.find((p) => p.characterId === 'character:hero')!;
    expect(hero.objectId).toBe('obj-city-a');
    expect(hero.regionObjectId).toBe('reg-east');
    expect(hero.regionTitle).toBe('东域');
    expect(hero.trailObjectIds).toEqual(['obj-capital-c', 'obj-city-a']);

    const rival = res.placements.find((p) => p.characterId === 'character:rival')!;
    expect(rival.objectId).toBe('obj-pass-b');
    expect(rival.locationId).toBe('loc-pass-b');

    // Only 1-hop rival triggers collision alert; 2-hop far rival does not
    expect(res.collisionAlerts).toHaveLength(1);
    expect(res.collisionAlerts[0]).toMatchObject({
      characterAName: '林渊',
      characterBName: '血煞长老',
      hops: 1,
      relationTension: 'hostile',
      severity: 'warning',
    });

    // Co-scheduled pair is suppressed
    const suppressed = projectCharactersOnAtlas({
      workspace,
      characters: [
        {
          subjectId: 'character:hero',
          sourceCardId: 'card-hero',
          name: '林渊',
          locationRef: 'loc-city-a',
        },
        {
          subjectId: 'character:rival',
          sourceCardId: 'card-rival',
          name: '血煞长老',
          locationRef: 'loc-pass-b',
        },
      ],
      relations: [
        { fromCharacterId: 'card-hero', toCharacterId: 'card-rival', relationType: '宿敌' },
      ],
      coScheduledPairs: [['card-hero', 'card-rival']],
    });
    expect(suppressed.collisionAlerts).toHaveLength(0);
  });
});

describe('spatial-plot-alignment: custom world tables spatial projection', () => {
  it('projects enabled spatialBinding tables onto Atlas objects and groups by location', () => {
    const workspace = makeTestWorkspace();
    const def: CustomWorldTableDef = {
      tableId: 'garrison_ledger',
      schemaVersion: 1,
      name: '边疆驻军表',
      category: 'faction_economy',
      mode: 'multi_row',
      primaryKeyColumn: 'id',
      columns: [
        { key: 'id', label: '编号', type: 'text', overflowCarry: true },
        { key: 'place', label: '驻地', type: 'text', overflowCarry: true },
        { key: 'garrison', label: '驻军', type: 'number', unit: '人', overflowCarry: true },
        { key: 'tax_rate', label: '税率', type: 'number', unit: '%', overflowCarry: true },
      ],
      invariants: [],
      promptTier: 'scene_brief',
      spatialBinding: {
        enabled: true,
        locationColumnKey: 'place',
        overlayColumnKeys: ['garrison', 'tax_rate'],
        primaryMetricKey: 'garrison',
      },
    };
    const disabledDef: CustomWorldTableDef = {
      ...def,
      tableId: 'non_spatial',
      spatialBinding: { enabled: false },
    };
    const rows: CustomTableRow[] = [
      {
        rowKey: 'r1',
        values: { id: 'r1', place: 'subject://loc-city-a', garrison: 3500, tax_rate: 12 },
      },
      {
        rowKey: 'r2',
        values: { id: 'r2', place: 'location:loc-pass-b', garrison: 1200, tax_rate: 5 },
      },
    ];

    const metrics = projectCustomTablesToAtlasLocations({
      workspace,
      tables: [
        { def, rows },
        { def: disabledDef, rows },
      ],
    });
    expect(metrics).toHaveLength(2);
    expect(metrics[0]).toMatchObject({
      objectId: 'obj-city-a',
      locationId: 'loc-city-a',
      locationTitle: '寒霜城',
      primaryMetricKey: 'garrison',
      primaryMetricValue: 3500,
      primaryMetricUnit: '人',
    });
    expect(metrics[1]).toMatchObject({
      objectId: 'obj-pass-b',
      locationId: 'loc-pass-b',
      locationTitle: '霜风关',
      primaryMetricValue: 1200,
    });

    const grouped = groupCustomTableMetricsByLocation(metrics);
    expect(Object.keys(grouped).sort()).toEqual(['obj-city-a', 'obj-pass-b']);
  });
});

describe('spatial-plot-alignment: fog <-> promise_registry <-> info_release synchronization', () => {
  it('locks planted secret promises into SpatialFogExtensionV1 and unlocks on payoff / info_release reveal', () => {
    const workspace = makeTestWorkspace();

    // Preserves other extensions when upserting spatial-fog
    const preserved = upsertSpatialFogExtension(
      [{ namespace: 'closure:narrative-spatial', schemaVersion: 1, payload: { mapTierRank: 2 } }],
      { defaultVisibility: 'rumored', surfaceFacadeTitle: '表象名称' },
    );
    expect(preserved).toHaveLength(2);

    // 1. Before payoff: secret vault remains unrevealed to reader, hidden in reader POV
    const beforePayoff = syncSpatialFogWithPromisesAndInfoRelease({
      workspace,
      promiseRegistry: {
        promises: [
          {
            id: 'prom-secret-vault',
            title: '古宅暗室的秘密',
            category: 'secret',
            status: 'open',
            related_asset_ids: ['loc-secret-vault'],
          },
          {
            id: 'prom-pass-secret',
            title: '霜风关暗桩密道',
            category: 'secret',
            status: 'open',
            related_asset_ids: ['loc-pass-b'],
          },
        ],
      },
      asOfChapterOrdinal: 5,
      episodeOrderMap: { 'ep-10': 10 },
    });
    const vaultFog = beforePayoff.fogBindings.find((f) => f.targetId === 'obj-secret-vault')!;
    expect(vaultFog.isRevealedToReader).toBe(false);
    expect(vaultFog.defaultVisibility).toBe('secret_author_only');
    // Unmarked object linked to secret promise automatically proposes secret_author_only fog delta!
    expect(
      beforePayoff.updates.some(
        (u) => u.id === 'obj-pass-b' && u.after.linkedPromiseId === 'prom-pass-secret',
      ),
    ).toBe(true);
    expect(
      beforePayoff.suggestedDeltas.some((d) => d.collection === 'objects' && d.id === 'obj-pass-b'),
    ).toBe(true);

    // Viewpoint checks
    expect(
      isEntityVisibleInViewpoint(workspace.objects['obj-secret-vault']!.extensions, 'author')
        .visible,
    ).toBe(true);
    expect(
      isEntityVisibleInViewpoint(workspace.objects['obj-secret-vault']!.extensions, 'reader')
        .visible,
    ).toBe(false);
    expect(
      isEntityVisibleInViewpoint(
        workspace.objects['obj-secret-vault']!.extensions,
        'character:char-villain',
      ).visible,
    ).toBe(true);
    expect(
      isEntityVisibleInViewpoint(
        workspace.objects['obj-secret-vault']!.extensions,
        'character:char-hero',
      ).visible,
    ).toBe(false);

    // 2. After payoff & info_release reveal: automatically populates readerUnlockedAtEpisodeId & linkedInfoReleaseEntryId
    const afterPayoff = syncSpatialFogWithPromisesAndInfoRelease({
      workspace,
      promiseRegistry: {
        promises: [
          {
            id: 'prom-secret-vault',
            title: '古宅暗室的秘密',
            category: 'secret',
            status: 'fulfilled',
            related_asset_ids: ['loc-secret-vault'],
          },
        ],
        occurrences: [
          {
            promiseId: 'prom-secret-vault',
            kind: 'payoff',
            episodeId: 'ep-10',
            sceneRef: 'sc-10',
            semanticClaim: { conclusion: 'fulfills' },
          },
        ],
      },
      infoReleaseMap: {
        entries: [
          {
            id: 'ir-10',
            sceneRef: 'sc-10',
            episodeId: 'ep-10',
            reveal: ['主角触发机关发现了古宅暗室'],
          },
        ],
      },
      asOfChapterOrdinal: 10,
      episodeOrderMap: { 'ep-10': 10 },
    });
    const unlockedVault = afterPayoff.fogBindings.find((f) => f.targetId === 'obj-secret-vault')!;
    expect(unlockedVault.isRevealedToReader).toBe(true);
    expect(unlockedVault.readerUnlockedAtEpisodeId).toBe('ep-10');
    expect(unlockedVault.linkedInfoReleaseEntryId).toBe('ir-10');
    expect(
      afterPayoff.updates.some(
        (u) => u.id === 'obj-secret-vault' && u.after.readerUnlockedAtEpisodeId === 'ep-10',
      ),
    ).toBe(true);
  });

  it('Major-1: fails closed for far-future/unmapped unlock episodes, missing asOfChapterOrdinal, and future chapter-10 payoff at chapter 2', () => {
    const workspace = makeTestWorkspace();
    const farFutureSecretExt = upsertSpatialFogExtension(undefined, {
      defaultVisibility: 'secret_author_only',
      discoveredByCharacterIds: ['char-villain'],
      readerUnlockedAtEpisodeId: 'ep-99',
    });
    const rumoredFutureExt = upsertSpatialFogExtension(undefined, {
      defaultVisibility: 'rumored',
      surfaceFacadeTitle: '废弃客栈',
      readerUnlockedAtEpisodeId: 'ep-10',
    });

    // Missing asOfChapterOrdinal or unmapped ep-99 MUST fail closed (never unlock early)
    expect(isEntityVisibleInViewpoint(farFutureSecretExt, 'reader')).toMatchObject({
      visible: false,
      masked: true,
      visibility: 'secret_author_only',
    });
    expect(
      isEntityVisibleInViewpoint(farFutureSecretExt, 'reader', {
        asOfChapterOrdinal: 10,
        episodeOrderMap: { 'ep-1': 1, 'ep-10': 10 },
      }),
    ).toMatchObject({ visible: false, masked: true });
    expect(isEntityVisibleInViewpoint(farFutureSecretExt, 'character:char-hero')).toMatchObject({
      visible: false,
      masked: true,
    });
    expect(
      isEntityVisibleInViewpoint(farFutureSecretExt, 'character:char-hero', {
        asOfChapterOrdinal: 10,
        episodeOrderMap: { 'ep-1': 1, 'ep-10': 10 },
      }),
    ).toMatchObject({ visible: false, masked: true });
    // Discovered character and author still see it
    expect(isEntityVisibleInViewpoint(farFutureSecretExt, 'character:char-villain')).toMatchObject({
      visible: true,
      masked: false,
    });
    expect(isEntityVisibleInViewpoint(farFutureSecretExt, 'author')).toMatchObject({
      visible: true,
      masked: false,
    });

    // Rumored facade stays masked when asOfChapterOrdinal is missing or < unlock ordinal
    expect(isEntityVisibleInViewpoint(rumoredFutureExt, 'reader')).toMatchObject({
      visible: true,
      masked: true,
      displayTitle: '废弃客栈',
      visibility: 'rumored',
    });
    expect(
      isEntityVisibleInViewpoint(rumoredFutureExt, 'reader', {
        asOfChapterOrdinal: 2,
        episodeOrderMap: { 'ep-2': 2, 'ep-10': 10 },
      }),
    ).toMatchObject({
      visible: true,
      masked: true,
      displayTitle: '废弃客栈',
    });
    expect(
      isEntityVisibleInViewpoint(rumoredFutureExt, 'reader', {
        asOfChapterOrdinal: 10,
        episodeOrderMap: { 'ep-2': 2, 'ep-10': 10 },
      }),
    ).toMatchObject({
      visible: true,
      masked: false,
    });

    // Future chapter-10 fulfilled promise + info_release reveal MUST stay locked at chapter 2
    const futurePayoffInput = {
      workspace,
      promiseRegistry: {
        promises: [
          {
            id: 'prom-secret-vault',
            title: '古宅暗室的秘密',
            category: 'secret',
            status: 'fulfilled',
            related_asset_ids: ['loc-secret-vault'],
          },
        ],
        occurrences: [
          {
            promiseId: 'prom-secret-vault',
            kind: 'payoff' as const,
            episodeId: 'ep-10',
            sceneRef: 'sc-10',
            semanticClaim: { conclusion: 'fulfills' },
          },
        ],
      },
      infoReleaseMap: {
        entries: [
          {
            id: 'ir-10',
            sceneRef: 'sc-10',
            episodeId: 'ep-10',
            reveal: ['主角触发机关发现了古宅暗室'],
          },
        ],
      },
    };

    const atChapter2 = syncSpatialFogWithPromisesAndInfoRelease({
      ...futurePayoffInput,
      asOfChapterOrdinal: 2,
      episodeOrderMap: { 'ep-2': 2, 'ep-10': 10 },
    });
    const vaultAtCh2 = atChapter2.fogBindings.find((f) => f.targetId === 'obj-secret-vault')!;
    expect(vaultAtCh2.readerUnlockedAtEpisodeId).toBe('ep-10');
    expect(vaultAtCh2.isRevealedToReader).toBe(false);

    // Missing asOfChapterOrdinal also fails closed
    const withoutOrdinal = syncSpatialFogWithPromisesAndInfoRelease({
      ...futurePayoffInput,
      episodeOrderMap: { 'ep-2': 2, 'ep-10': 10 },
    });
    expect(
      withoutOrdinal.fogBindings.find((f) => f.targetId === 'obj-secret-vault')!.isRevealedToReader,
    ).toBe(false);

    // Unmapped episode in episodeOrderMap also fails closed
    const unmappedEp = syncSpatialFogWithPromisesAndInfoRelease({
      ...futurePayoffInput,
      asOfChapterOrdinal: 99,
      episodeOrderMap: { 'ep-2': 2 },
    });
    expect(
      unmappedEp.fogBindings.find((f) => f.targetId === 'obj-secret-vault')!.isRevealedToReader,
    ).toBe(false);

    // Once chapter reaches 10, it unlocks cleanly
    const atChapter10 = syncSpatialFogWithPromisesAndInfoRelease({
      ...futurePayoffInput,
      asOfChapterOrdinal: 10,
      episodeOrderMap: { 'ep-2': 2, 'ep-10': 10 },
    });
    expect(
      atChapter10.fogBindings.find((f) => f.targetId === 'obj-secret-vault')!.isRevealedToReader,
    ).toBe(true);
  });
});

describe('spatial-plot-alignment: computeSpatialContinuityIssuesPure', () => {
  it('detects spatial-travel-conflict and spatial-secret-leak, and downgrades both under freeform_override / art_overrides', () => {
    const workspace = makeTestWorkspace();

    const issues = computeSpatialContinuityIssuesPure({
      workspace,
      assetCards: [
        { id: 'loc-city-a', name: '寒霜城', type: 'location' },
        { id: 'loc-capital-c', name: '玄京', type: 'location' },
        { id: 'loc-secret-vault', name: '古宅暗室', type: 'location' },
        { id: 'char-hero', name: '林渊', type: 'character' },
      ],
      sceneGraph: {
        lines: [{ id: 'line-main', name: '主线', visibility: { status: 'open' } }],
        nodes: [
          {
            id: 'sc-1',
            title: '寒霜城出发',
            lineId: 'line-main',
            episodeId: 'ep-1',
            storyTime: 1,
            storyTimeLabel: '第1日 清晨',
            assetRefs: ['char-hero', 'loc-city-a'],
          },
          {
            id: 'sc-2',
            title: '瞬抵玄京大殿',
            lineId: 'line-main',
            episodeId: 'ep-1',
            storyTime: 1,
            storyTimeLabel: '第1日 上午',
            assetRefs: ['char-hero', 'loc-capital-c'],
          },
          {
            id: 'sc-3',
            title: '误闯未揭晓暗室',
            lineId: 'line-main',
            episodeId: 'ep-2',
            storyTime: 5,
            assetRefs: ['loc-secret-vault'],
          },
        ],
        art_overrides: [],
      },
    });

    const travelIssue = issues.find((i) => i.issueCode === 'spatial-travel-conflict');
    const secretIssue = issues.find((i) => i.issueCode === 'spatial-secret-leak');
    expect(travelIssue).toBeDefined();
    expect(travelIssue).toMatchObject({
      sceneId: 'sc-2',
      fromSceneId: 'sc-1',
      severity: 'warning',
      exempted: false,
      overrideCheckKey: 'spatial-travel-conflict',
    });
    expect(secretIssue).toBeDefined();
    expect(secretIssue).toMatchObject({
      sceneId: 'sc-3',
      objectId: 'obj-secret-vault',
      severity: 'warning',
      exempted: false,
      overrideCheckKey: 'spatial-secret-leak',
    });

    // Now apply art_overrides & freeform_override -> strictly downgraded to 'info'
    const exempted = computeSpatialContinuityIssuesPure({
      workspace,
      assetCards: [
        { id: 'loc-city-a', name: '寒霜城', type: 'location' },
        { id: 'loc-capital-c', name: '玄京', type: 'location' },
        { id: 'loc-secret-vault', name: '古宅暗室', type: 'location' },
        { id: 'char-hero', name: '林渊', type: 'character' },
      ],
      sceneGraph: {
        lines: [{ id: 'line-main', name: '主线', visibility: { status: 'open' } }],
        nodes: [
          {
            id: 'sc-1',
            lineId: 'line-main',
            episodeId: 'ep-1',
            storyTime: 1,
            storyTimeLabel: '第1日 清晨',
            assetRefs: ['char-hero', 'loc-city-a'],
          },
          {
            id: 'sc-2',
            lineId: 'line-main',
            episodeId: 'ep-1',
            storyTime: 1,
            storyTimeLabel: '第1日 上午',
            assetRefs: ['char-hero', 'loc-capital-c'],
          },
          {
            id: 'sc-3',
            lineId: 'line-main',
            episodeId: 'ep-2',
            storyTime: 5,
            assetRefs: ['loc-secret-vault'],
            spatialTransition: {
              mode: 'freeform_override',
              freeformOverride: { reason: '戏剧反讽提前展示反派视角暗室' },
            },
          },
        ],
        art_overrides: [
          { check: 'spatial-travel-conflict', scope: 'sc-2', reason: '平行蒙太奇切镜' },
        ],
      },
    });

    const exTravel = exempted.find((i) => i.issueCode === 'spatial-travel-conflict');
    const exSecret = exempted.find((i) => i.issueCode === 'spatial-secret-leak');
    expect(exTravel).toMatchObject({ severity: 'info', exempted: true });
    expect(exSecret).toMatchObject({ severity: 'info', exempted: true });

    // Zero-map workspace returns [] with zero noise
    expect(
      computeSpatialContinuityIssuesPure({ workspace: null, sceneGraph: { nodes: [] } }),
    ).toEqual([]);
  });
});
