import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { WORKSPACE_DIRECTORY_NAME } from '@closure/shared-contracts';
import { serializeAtlasDocument, type AtlasWorkspace } from '@closure/shared-contracts/atlas';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { closeProjectSqliteDatabase } from '@closure/storage-engine/db/projectDatabase';
import { allowPath } from '@closure/shell-core/core/pathGuard';
import {
  buildWikiCacheKey,
  getResearchCacheEntry,
  listResearchCacheEntries,
  searchResearchCachePool,
} from '../main/research/researchCachePool';
import {
  ANTAGONIST_PHILOSOPHY_REDTEAM_SISTER,
  GENRE_FORMATIONS,
  hasAntagonistPhilosophyOverlaySignal,
  hasExternalLoreOrAdaptationSignal,
  resolveFormationForInquiry,
  resolveInquiryGenrePreset,
} from '@closure/creative-domains/runtime/deepInquiry/genreSisterTemplates';
import {
  createInquiryRun,
  waitForInquiryRunIdle,
} from '../main/runtime/deepInquiry/inquiryGraphV20';
import {
  DynamicRequestLeaseTracker,
  setDeepInquiryModelDriverForTests,
  type InquiryModelCallInput,
  type InquiryModelCallResult,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  assertDeepInquiryReadonlyToolAllowed,
  assertDeepInquiryReadonlyToolPolicy,
  executeDeepInquiryReadonlyRetrievalTool,
  queryDeepInquiryUnifiedRetrievalBundle,
} from '../main/runtime/deepInquiry/novelContextTools';
import {
  docList,
  rankDocumentsForInquiryQuery,
  setPageIndexVisionBridgeForTests,
} from '../main/runtime/deepInquiry/pageIndexTools';
import {
  runDeepReadingAction,
  startDeepReadingSession,
} from '../main/runtime/deepInquiry/readingEngine';
import {
  deepResearchWebAndWikisForInquiry,
  setInquirySearchAcquireAdapterForTests,
} from '../main/runtime/deepInquiry/searchAcquireTools';
import {
  runSisterCardsBatch,
  shouldEnableWebResearchForSister,
} from '../main/runtime/deepInquiry/sisterNetwork';
import {
  closeAllDeepInquiryStores,
  getDeepInquiryStore,
} from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

const tempDirs: string[] = [];

const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeTempProject(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'closure-di-w6b-'));
  allowPath(dir);
  tempDirs.push(dir);
  return dir;
}

function mockModelResult(text: string, totalTokens = 120): InquiryModelCallResult {
  return {
    text,
    inputTokens: Math.floor(totalTokens / 2),
    outputTokens: totalTokens - Math.floor(totalTokens / 2),
    totalTokens,
    modelLabel: 'mock-w6b',
    supportsVision: false,
  };
}

afterEach(() => {
  setDeepInquiryModelDriverForTests(null);
  setInquirySearchAcquireAdapterForTests(null);
  setPageIndexVisionBridgeForTests(null);
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    try {
      closeProjectSqliteDatabase(dir);
    } catch {
      // ignore
    }
  }
});

afterAll(() => {
  closeAllDeepInquiryStores();
  for (const dir of tempDirs) {
    try {
      closeProjectSqliteDatabase(dir);
    } catch {
      // ignore
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore Windows cleanup races
    }
  }
});

describe('Wave 6B: Deep Inquiry Full Web/Wiki Research, Scheme C Cache Pool, Formation Overlay & Internal Readonly Unblocking', () => {
  it('routes secondary-creation / HOI4 / TFR / Mod / crossover prompts past default project genre_tags and overlays lore-wiki-synthesizer onto original formations', () => {
    const projectRoot = makeTempProject();
    writeFileSync(
      path.join(projectRoot, 'project.yaml'),
      [
        'meta:',
        '  project_id: proj-w6b-genre',
        'creative_brief:',
        '  title: 原创奇幻长篇',
        '  genre_tags:',
        '    - 奇幻',
        '    - 权谋',
      ].join('\n'),
      'utf8',
    );

    // 1. Even with original project genre_tags, explicit Mod / HOI4 / TFR / Wiki signals route to niche-lore-archivist
    expect(
      hasExternalLoreOrAdaptationSignal('钢铁雄心4 烈焰升腾 Mod 的美国内战阵营与时间线考据'),
    ).toBe(true);
    expect(hasExternalLoreOrAdaptationSignal('主角穿越到 HOI4 TFR 世界观后的势力博弈')).toBe(true);
    expect(
      resolveInquiryGenrePreset({
        rootQuestion: '钢铁雄心4 烈焰升腾 Mod 阵营时间线与关键人物考据',
        projectPath: projectRoot,
      }),
    ).toBe('niche-lore-archivist');

    // 2. Any original formation dynamically overlays `lore-wiki-synthesizer` when external lore or enableWebResearch is set
    const overlaid = resolveFormationForInquiry({
      preset: 'worldbuilding-progressive',
      rootQuestion: '在原创赛博都市里联动烈焰升腾 Mod 势力与现实军事制度',
    });
    expect(overlaid.sisters.some((s) => s.sisterId === 'lore-wiki-synthesizer')).toBe(true);
    expect(overlaid.sisters.some((s) => s.sisterId === 'wb-rules-cost')).toBe(true);

    const overlaidByFlag = resolveFormationForInquiry({
      preset: 'romance-psychological',
      rootQuestion: '两位主角的情感拉扯',
      enableWebResearch: true,
    });
    expect(overlaidByFlag.sisters.some((s) => s.sisterId === 'lore-wiki-synthesizer')).toBe(true);
  });

  it('Wave 8: strengthens WORLDBUILDING_FORMATION and conditionally overlays antagonist-philosophy-redteam without breaking the 4-preset Enum', () => {
    // 1. Preserve exact 4-preset Enum contract (zero Enum expansion or breaking change)
    expect(Object.keys(GENRE_FORMATIONS).sort()).toEqual([
      'mystery-asymmetry',
      'niche-lore-archivist',
      'romance-psychological',
      'worldbuilding-progressive',
    ]);

    // 2. WORLDBUILDING_FORMATION wb-rules-cost & redTeamDirective stress-test axiom + energy-as-curse + 3-tier ecology + multi-civ artifacts + dual-layer truth
    const wbFormation = GENRE_FORMATIONS['worldbuilding-progressive'];
    const rulesSister = wbFormation.sisters.find((s) => s.sisterId === 'wb-rules-cost');
    expect(rulesSister).toBeDefined();
    expect(rulesSister!.systemDirective).toContain('单一反常识公理四问');
    expect(rulesSister!.systemDirective).toContain('能源即绝症');
    expect(rulesSister!.systemDirective).toContain('三方阶层生态');
    expect(rulesSister!.systemDirective).toContain('多文明器物分化');
    expect(rulesSister!.systemDirective).toContain('表里双层真相');
    expect(wbFormation.redTeamDirective).toContain('单一反常识公理四问');
    expect(wbFormation.redTeamDirective).toContain('能源即绝症');
    expect(wbFormation.redTeamDirective).toContain('三方阶层生态');
    expect(wbFormation.redTeamDirective).toContain('多文明器物分化');
    expect(wbFormation.redTeamDirective).toContain('表里双层真相');

    // 3. Conditional overlay: triggers on antagonist / salvation / utopia / philosophy / topology / anti-camera signals
    const triggerQueries = [
      '设计第一卷终极反派的 80/20 救世方案与主角立场碰撞',
      '如何用无痛乌托邦哲学母题构建全书立意而不落入说教',
      '百万字长篇如何规划跨卷拓扑并解决主角摄像头化问题',
    ];
    for (const q of triggerQueries) {
      expect(hasAntagonistPhilosophyOverlaySignal(q), `should trigger on: ${q}`).toBe(true);
      const overlaid = resolveFormationForInquiry({
        preset: 'worldbuilding-progressive',
        rootQuestion: q,
      });
      expect(overlaid.preset).toBe('worldbuilding-progressive');
      expect(
        overlaid.sisters.some((s) => s.sisterId === ANTAGONIST_PHILOSOPHY_REDTEAM_SISTER.sisterId),
      ).toBe(true);
      expect(
        overlaid.sisters.find((s) => s.sisterId === 'antagonist-philosophy-redteam')?.sisterPersona,
      ).toBe('反派救世辩证法与哲学张力红队官');
      expect(overlaid.redTeamDirective).toContain('80/20');
      expect(overlaid.redTeamDirective).toContain('禁口号辩经');
    }

    // 4. Stacks cleanly with Wiki overlay and also works on niche-lore-archivist without duplication
    const dualOverlay = resolveFormationForInquiry({
      preset: 'worldbuilding-progressive',
      rootQuestion: '参考明日方舟风格设计本作宿敌 BOSS 的救世哲学张力',
    });
    expect(dualOverlay.sisters.some((s) => s.sisterId === 'lore-wiki-synthesizer')).toBe(true);
    expect(dualOverlay.sisters.some((s) => s.sisterId === 'antagonist-philosophy-redteam')).toBe(
      true,
    );

    const nicheWithAntag = resolveFormationForInquiry({
      preset: 'niche-lore-archivist',
      rootQuestion: '考据原作大反派救世纲领与哲学隐喻',
    });
    expect(nicheWithAntag.sisters.some((s) => s.sisterId === 'antagonist-philosophy-redteam')).toBe(
      true,
    );

    // 5. Does NOT falsely overlay on routine non-antagonist / light daily queries
    expect(hasAntagonistPhilosophyOverlaySignal('设计一座海港城市的货币汇率与集市物价')).toBe(
      false,
    );
    const plainWb = resolveFormationForInquiry({
      preset: 'worldbuilding-progressive',
      rootQuestion: '设计一座海港城市的货币汇率与集市物价',
    });
    expect(plainWb.sisters.some((s) => s.sisterId === 'antagonist-philosophy-redteam')).toBe(false);
    expect(plainWb).toBe(GENRE_FORMATIONS['worldbuilding-progressive']);
  });

  it('unlocks all-template multi-page Wiki deep reading even when local materials exist, persists full articles to Scheme C cache pool, and recalls them via recall_story(materials)', async () => {
    const projectRoot = makeTempProject();
    mkdirSync(path.join(projectRoot, 'materials'), { recursive: true });
    writeFileSync(
      path.join(projectRoot, 'materials', 'existing-local-note.md'),
      '# 本地已有草稿\n这是一份本地已存在的普通设定笔记，不应锁死联网考据！\n',
      'utf8',
    );

    // Verify deadlock is gone: even with worldbuilding-progressive AND localEvidenceCount > 0!
    expect(
      shouldEnableWebResearchForSister({
        genrePreset: 'worldbuilding-progressive',
        rootQuestion: '烈焰升腾 Mod 的美国内战主要派系与关键时间线',
        cardQuestion: '梳理烈焰升腾时间线与四大阵营机制',
        sisterId: 'wb-factions-stakes',
        localEvidenceCount: 5,
      }),
    ).toBe(true);

    expect(
      shouldEnableWebResearchForSister({
        enableWebResearch: true,
        genrePreset: 'romance-psychological',
        rootQuestion: '纯原创感情戏',
        cardQuestion: '心理剖析',
        sisterId: 'psy-subtext-duality',
        localEvidenceCount: 10,
      }),
    ).toBe(true);

    expect(
      shouldEnableWebResearchForSister({
        enableWebResearch: false,
        genrePreset: 'niche-lore-archivist',
        rootQuestion: '烈焰升腾 Wiki',
        cardQuestion: 'Wiki 考据',
        sisterId: 'lore-wiki-synthesizer',
        localEvidenceCount: 0,
      }),
    ).toBe(false);

    const fetchedUrls: string[] = [];
    setInquirySearchAcquireAdapterForTests({
      async searchWeb({ query }) {
        return {
          query,
          queryVariants: [query],
          hits: [
            {
              title: 'The Fire Rises',
              url: 'https://thefireriseswiki.miraheze.org/wiki/The_Fire_Rises',
              snippet: 'Overview of The Fire Rises HOI4 mod.',
              engines: ['wiki:miraheze:thefireriseswiki.miraheze.org'],
              siteId: 'miraheze:thefireriseswiki.miraheze.org',
              wikiTitle: 'The Fire Rises',
              sourceKind: 'wiki',
            },
            {
              title: 'Second American Civil War',
              url: 'https://thefireriseswiki.miraheze.org/wiki/Second_American_Civil_War',
              snippet: 'Factions and timeline of the Second American Civil War.',
              engines: ['wiki:miraheze:thefireriseswiki.miraheze.org'],
              siteId: 'miraheze:thefireriseswiki.miraheze.org',
              wikiTitle: 'Second American Civil War',
              sourceKind: 'wiki',
            },
            {
              title: 'Union of America',
              url: 'https://thefireriseswiki.miraheze.org/wiki/Union_of_America',
              snippet: 'Federal government faction details.',
              engines: ['wiki:miraheze:thefireriseswiki.miraheze.org'],
              siteId: 'miraheze:thefireriseswiki.miraheze.org',
              wikiTitle: 'Union of America',
              sourceKind: 'wiki',
            },
            {
              title: 'American Constitutional Government',
              url: 'https://thefireriseswiki.miraheze.org/wiki/American_Constitutional_Government',
              snippet: 'Denver faction leadership and mechanics.',
              engines: ['wiki:miraheze:thefireriseswiki.miraheze.org'],
              siteId: 'miraheze:thefireriseswiki.miraheze.org',
              wikiTitle: 'American Constitutional Government',
              sourceKind: 'wiki',
            },
            {
              title: 'Patriot Front',
              url: 'https://thefireriseswiki.miraheze.org/wiki/Patriot_Front',
              snippet: 'New England faction lore and paths.',
              engines: ['wiki:miraheze:thefireriseswiki.miraheze.org'],
              siteId: 'miraheze:thefireriseswiki.miraheze.org',
              wikiTitle: 'Patriot Front',
              sourceKind: 'wiki',
            },
          ],
          warnings: [],
        };
      },
      async fetchCleanMarkdown({ url, wikiTitle }) {
        fetchedUrls.push(url);
        return {
          ok: true,
          title: wikiTitle ?? url,
          finalUrl: url,
          markdown: `# ${wikiTitle ?? url}\n\n这是从官方 Miraheze Wiki 抓取的完整词条正文（${url}），包含阵营机制、人物清单与 2021 年关键事件时间线。`,
          via: 'mediawiki-fastlane',
        };
      },
    });

    let capturedPrompt = '';
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        if (input.role === 'research') {
          capturedPrompt += `\n${input.userPrompt}`;
        }
        if (input.role === 'coordinator' && input.systemPrompt.includes('subtasks')) {
          return mockModelResult(
            JSON.stringify({
              subtasks: [
                {
                  title: '烈焰升腾官方 Wiki 阵营与时间线摸排',
                  question: '烈焰升腾 Mod 第二次美国内战核心阵营与时间线设定是什么？',
                  sisterId: 'lore-wiki-synthesizer',
                  sisterPersona: '多源百科与亚文化语境官',
                },
              ],
            }),
            120,
          );
        }
        return mockModelResult('已完成基于官方 Wiki 全文的深度考据分析。', 120);
      },
    });

    const created = await createInquiryRun({
      projectPath: projectRoot,
      rootQuestion: '烈焰升腾 Mod 第二次美国内战世界观与阵营考据',
      genrePreset: 'worldbuilding-progressive',
      scalePreset: 'light',
      depth: 1,
      enableWebResearch: true,
    });
    expect(created.ok).toBe(true);
    await waitForInquiryRunIdle(projectRoot, created.run!.runId);

    // Must deep-read ALL 5 Wiki articles (not capped at 3 or 4 snippets!) even though local materials exist!
    expect(fetchedUrls.length).toBeGreaterThanOrEqual(5);
    expect(capturedPrompt).toContain('Second American Civil War');
    expect(capturedPrompt).toContain('Patriot Front');
    expect(capturedPrompt).toContain('真联网 Wiki 与权威网页全文深读');

    // Scheme C SQLite FTS5 cache pool must contain all 5 persisted Wiki full articles!
    const cachedList = listResearchCacheEntries({ projectPath: projectRoot, limit: 20 });
    expect(cachedList.length).toBeGreaterThanOrEqual(5);
    expect(cachedList.every((e) => e.sourceKind === 'deep-inquiry')).toBe(true);

    const exactKey = buildWikiCacheKey(
      'miraheze:thefireriseswiki.miraheze.org',
      'Second American Civil War',
    );
    const cachedEntry = getResearchCacheEntry({ projectPath: projectRoot, cacheKey: exactKey });
    expect(cachedEntry?.contentMarkdown).toContain('2021 年关键事件时间线');

    // FTS5 search & recall_story(mode="materials") must transparently recall cached entries!
    const ftsHits = searchResearchCachePool({
      projectPath: projectRoot,
      query: 'Miraheze Wiki',
      limit: 10,
    });
    expect(ftsHits.length).toBeGreaterThanOrEqual(1);

    const recallMaterials = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectRoot,
      toolId: 'recall_story',
      params: { mode: 'materials', query: 'Second American Civil War' },
    });
    expect(recallMaterials.ok).toBe(true);
    expect(recallMaterials.output).toContain('考据缓存池');
    expect(recallMaterials.output).toContain('Second American Civil War');

    // Second deep research call reuses Scheme C cache pool with 0 redundant fetches for already cached URLs!
    const beforeSecondCount = fetchedUrls.length;
    const secondPass = await deepResearchWebAndWikisForInquiry({
      projectPath: projectRoot,
      query: 'Miraheze Wiki 阵营机制',
      genrePreset: 'niche-lore-archivist',
    });
    expect(secondPass.cachePoolEntries.length).toBeGreaterThanOrEqual(5);
    expect(fetchedUrls.length).toBe(beforeSecondCount);
  });

  it('scans all materials/ + research/ + references/ beyond 4 files and wires docPageImage for MinerU PDF chart pages', async () => {
    const projectRoot = makeTempProject();
    mkdirSync(path.join(projectRoot, 'materials'), { recursive: true });
    mkdirSync(path.join(projectRoot, 'research'), { recursive: true });
    mkdirSync(path.join(projectRoot, 'references'), { recursive: true });

    // Create 6 filler files in materials/ so the target doc would have been dropped by old `slice(0, 4)`
    for (let i = 1; i <= 6; i += 1) {
      writeFileSync(
        path.join(projectRoot, 'materials', `0${i}-filler.md`),
        `# 占位文档 ${i}\n无关日常琐事与背景草稿 ${i}。\n`,
        'utf8',
      );
    }
    writeFileSync(
      path.join(projectRoot, 'research', 'iron-fleet-logistics.md'),
      '# 铁锚舰队后勤补给线考据\n铁锚舰队依靠北港煤栈与霜海峡中转站维系冬季远洋续航。\n',
      'utf8',
    );
    writeFileSync(
      path.join(projectRoot, 'references', 'naval-artillery-manual.md'),
      '# 舰炮射程与穿甲弹道参考\n主炮最大仰角三十度时有效穿甲射程可达二十二公里。\n',
      'utf8',
    );

    // Seed a MinerU artifact with an embedded chart image on page 1
    const jobId = randomUUID();
    const jobDir = path.join(projectRoot, WORKSPACE_DIRECTORY_NAME, 'document-parse', jobId);
    mkdirSync(path.join(jobDir, 'members', 'images'), { recursive: true });
    const imgRel = 'images/chart-fleet.png';
    writeFileSync(path.join(jobDir, 'members', imgRel), TINY_PNG_BYTES);
    writeFileSync(
      path.join(jobDir, 'manifest.json'),
      JSON.stringify({
        schema: 'closure.mineru-artifacts.v1',
        jobId,
        title: '铁锚舰队作战海图集',
        sourceRelPath: 'materials/iron-fleet-chart.pdf',
        sourceByteHash: `sha256:${'d'.repeat(64)}`,
        recipeHash: 'e'.repeat(64),
        archiveHash: 'f'.repeat(64),
        markdown: '',
        coverage: 'complete',
        pages: [
          {
            pageIndex: 0,
            displayPage: 1,
            blocks: [
              { id: '0:0', kind: 'title', pageIndex: 0, text: '铁锚舰队霜海峡封锁线图' },
              {
                id: '0:1',
                kind: 'text',
                pageIndex: 0,
                text: '图中标明了铁锚舰队主力在霜海峡东口的布雷区与补给航线。',
              },
              {
                id: '0:2',
                kind: 'image',
                pageIndex: 0,
                text: '图 1：霜海峡布雷区示意图',
                assetToken: 'asset-fleet-chart-1',
              },
            ],
          },
        ],
        files: [
          {
            name: imgRel,
            sha256: createHash('sha256').update(TINY_PNG_BYTES).digest('hex'),
            bytes: TINY_PNG_BYTES.byteLength,
            assetToken: 'asset-fleet-chart-1',
          },
        ],
      }),
      'utf8',
    );

    const allDocs = docList(projectRoot);
    expect(allDocs.length).toBeGreaterThanOrEqual(9);
    expect(allDocs.some((d) => d.relPath === 'research/iron-fleet-logistics.md')).toBe(true);
    expect(allDocs.some((d) => d.relPath === 'references/naval-artillery-manual.md')).toBe(true);

    const ranked = rankDocumentsForInquiryQuery(projectRoot, '铁锚舰队 霜海峡 补给线 舰炮射程');
    expect(ranked.slice(0, 3).map((r) => r.doc.relPath)).toEqual(
      expect.arrayContaining([
        'research/iron-fleet-logistics.md',
        'references/naval-artillery-manual.md',
      ]),
    );

    let visionCalls = 0;
    setPageIndexVisionBridgeForTests(async () => {
      visionCalls += 1;
      return '海图清晰标注了霜海峡东口三道水雷阵与北港补给航道。';
    });

    let sisterPrompt = '';
    setDeepInquiryModelDriverForTests({
      supportsVisionForRole: () => false,
      async complete(input: InquiryModelCallInput): Promise<InquiryModelCallResult> {
        sisterPrompt += `\n${input.userPrompt}`;
        return mockModelResult('分析完成：已吸收海图图表视觉转述与研究/参考文献。', 100);
      },
    });

    // 1. Verify docPageImage + research/ + references/ inside runSisterCardsBatch
    const store = getDeepInquiryStore(projectRoot);
    const runId = 'inq-w6b-vision-1';
    const artifactDirRelPath = `${WORKSPACE_DIRECTORY_NAME}/inquiry/runs/${runId}`;
    store.insertRun({
      summary: {
        runId,
        projectPath: projectRoot,
        slug: runId,
        mode: 'research',
        title: '舰队考据',
        rootQuestion: '铁锚舰队霜海峡补给线与舰炮射程分析',
        genrePreset: 'worldbuilding-progressive',
        scalePreset: 'light',
        status: 'running',
        currentPhase: 'cards',
        dualLoopRound: 1,
        activeSistersCount: 1,
        unreadResults: 0,
        pendingAuthorDecisionCount: 0,
        tokensSettled: 0,
        unlimitedCeiling: true,
        leaseHealth: 'healthy',
        artifactDirRelPath,
        createdAtMs: Date.now(),
        updatedAtMs: Date.now(),
      },
      config: {
        depth: 1,
        sisterParallel: 1,
        materialDocIds: [],
        budget: { unlimitedCeiling: true },
        roleModels: {},
        enableWebResearch: false,
      },
    });
    store.upsertNode({
      nodeId: 'node-1',
      runId,
      kind: 'card_pack',
      depth: 1,
      status: 'pending',
      title: '舰队分析',
      question: '铁锚舰队霜海峡补给线与舰炮射程',
      coveredByCardIds: [],
      updatedAtMs: Date.now(),
    });
    const card = store.upsertCard({
      cardId: 'card-1',
      runId,
      nodeId: 'node-1',
      sisterId: 'wb-factions-stakes',
      sisterPersona: '势力生态与利益链架构师',
      question: '铁锚舰队霜海峡补给线与舰炮射程分析',
      status: 'pending',
      updatedAtMs: Date.now(),
    });

    const batchRes = await runSisterCardsBatch({
      projectPath: projectRoot,
      runId,
      artifactDirRelPath,
      rootQuestion: '铁锚舰队霜海峡补给线与舰炮射程分析',
      genrePreset: 'worldbuilding-progressive',
      cards: [card],
      sisterParallel: 1,
      enableWebResearch: false,
      leaseTracker: new DynamicRequestLeaseTracker({ unlimitedCeiling: true }),
    });

    expect(visionCalls).toBeGreaterThanOrEqual(1);
    expect(sisterPrompt).toContain('海图清晰标注了霜海峡东口三道水雷阵');
    expect(sisterPrompt).toContain('铁锚舰队依靠北港煤栈与霜海峡中转站');
    expect(sisterPrompt).toContain('有效穿甲射程可达二十二公里');
    expect(batchRes.cards[0]?.toolTraceSummary?.some((t) => t.startsWith('doc_page_image('))).toBe(
      true,
    );

    // 2. Verify docPageImage also wired in readingEngine.ts
    const prevVisionCalls = visionCalls;
    const readSession = await startDeepReadingSession({
      projectPath: projectRoot,
      docIds: [`mineru:${jobId}`],
      initialAction: 'overview',
      focusPrompt: '查看霜海峡布雷区图',
    });
    expect(readSession.ok).toBe(true);
    expect(visionCalls).toBeGreaterThan(prevVisionCalls);

    const compareTurn = await runDeepReadingAction({
      projectPath: projectRoot,
      sessionId: readSession.session!.sessionId,
      actionKind: 'compare',
      compareDocId: 'research:iron-fleet-logistics',
    });
    expect(compareTurn.ok).toBe(true);
  });

  it('admits all extended readonly tools, executes full 0.5.0 modes across facades, and wires Atlas chokepoints/route_sim/envelopment_radar in bundle', async () => {
    const projectRoot = makeTempProject();
    mkdirSync(path.join(projectRoot, 'maps'), { recursive: true });

    // Seed project.yaml with asset_cards, relationship_graph, creative_brief, episode_outlines, story_decisions, promise_registry, info_release_plan
    writeFileSync(
      path.join(projectRoot, 'project.yaml'),
      [
        'meta:',
        '  project_id: proj-w6b-facades',
        'creative_brief:',
        '  title: 霜海峡战记',
        '  logline: 围绕霜海峡要塞展开的多方海权博弈',
        '  genre_tags:',
        '    - 奇幻',
        'asset_cards:',
        '  - id: char_lin',
        '    type: character',
        '    name: 林澈',
        '    summary: 北境舰队参谋官',
        '  - id: char_mo',
        '    type: character',
        '    name: 莫言',
        '    summary: 银港商会特使',
        'relationship_graph:',
        '  nodes:',
        '    - id: char_lin',
        '    - id: char_mo',
        '  edges:',
        '    - source: char_lin',
        '      target: char_mo',
        '      relation: 秘密情报交换',
        'episode_outlines:',
        '  - id: ep01',
        '    title: 第一章 霜海峡夜袭',
        '    summary: 铁锚舰队试图封锁北港至霜峡关航道',
        'story_decisions:',
        '  - id: adr-01',
        '    title: 保留蒸汽铁甲舰时代科技上限',
        '    rationale: 避免出现超现代导弹破坏海战张力',
        'promise_registry:',
        '  promises:',
        '    - id: prom-01',
        '      title: 失踪的霜锚密令',
        '      episodeId: ep01',
        'info_release_plan:',
        '  - episodeId: ep01',
        '    fact: 银港封锁令已签署',
      ].join('\n'),
      'utf8',
    );

    // Seed Atlas workspace with a chokepoint bridge between NorthPort -> FrostPass -> IronCitadel
    const atlasDoc: AtlasWorkspace = {
      schemaVersion: 1,
      projectId: 'proj-w6b-facades',
      revision: 1,
      history: [],
      receipts: {},
      domains: {
        'dom-main': {
          version: 1,
          domainId: 'dom-main',
          title: '北境海域',
          geometryKind: 'plane',
          dimension: 2,
          capabilities: { read: true, write: true, compute: [], generate: [], render: [] },
          ruleRefs: [],
        },
      },
      frames: {},
      floors: {},
      objects: {
        'obj-north-port': {
          version: 1,
          objectId: 'obj-north-port',
          kind: 'settlement',
          title: '北港',
          domainId: 'dom-main',
          sourceRefs: [],
          adoption: 'adopted',
          properties: { summary: '北境主力补给港' },
        },
        'obj-frost-pass': {
          version: 1,
          objectId: 'obj-frost-pass',
          kind: 'landmark',
          title: '霜峡关',
          domainId: 'dom-main',
          sourceRefs: [],
          adoption: 'adopted',
          properties: { summary: '咽喉海防要塞' },
        },
        'obj-iron-citadel': {
          version: 1,
          objectId: 'obj-iron-citadel',
          kind: 'settlement',
          title: '铁锚堡',
          domainId: 'dom-main',
          sourceRefs: [],
          adoption: 'adopted',
          properties: { summary: '铁锚舰队母港' },
        },
      },
      connections: {
        'conn-1': {
          version: 1,
          connectionId: 'conn-1',
          from: { objectId: 'obj-north-port' },
          destination: { kind: 'object', objectId: 'obj-frost-pass' },
          direction: 'bidirectional',
          passageKind: 'path',
          distance: { value: 120, unit: 'km' },
          sourceRefs: [],
          adoption: 'adopted',
        },
        'conn-2': {
          version: 1,
          connectionId: 'conn-2',
          from: { objectId: 'obj-frost-pass' },
          destination: { kind: 'object', objectId: 'obj-iron-citadel' },
          direction: 'bidirectional',
          passageKind: 'path',
          distance: { value: 150, unit: 'km' },
          sourceRefs: [],
          adoption: 'adopted',
        },
      },
      maps: {},
      layers: {},
      features: {},
      bindings: {},
      assets: {},
    };
    writeFileSync(
      path.join(projectRoot, 'maps', 'atlas.json'),
      serializeAtlasDocument(atlasDoc),
      'utf8',
    );

    // 1. Extended readonly policy admits all readonly tools and still forbids write tools
    const admitted = assertDeepInquiryReadonlyToolPolicy([
      'recall_story',
      'read_chapters',
      'inspect_world',
      'inspect_plot',
      'inspect_atlas',
      'search_craft',
      'query_world_tables',
      'card_schema_read',
      'wiki_search',
      'wiki_read',
      'web_search',
      'web_fetch',
      'parse_document',
      'analyze_image',
    ]);
    expect(admitted.length).toBe(14);
    expect(() => assertDeepInquiryReadonlyToolAllowed('write_chapter')).toThrow(
      'deep-inquiry-mutation-tool-forbidden:write_chapter',
    );
    expect(() => assertDeepInquiryReadonlyToolAllowed('deep_inquiry_apply')).toThrow(
      'deep-inquiry-mutation-tool-forbidden:deep_inquiry_apply',
    );

    // 2. recall_story full modes
    const entriesRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectRoot,
      toolId: 'recall_story',
      params: { mode: 'entries', query: '林澈' },
    });
    expect(entriesRes.itemsCount).toBeGreaterThanOrEqual(1);
    expect(entriesRes.output).toContain('北境舰队参谋官');

    const relGraphRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectRoot,
      toolId: 'recall_story',
      params: { mode: 'relationship_graph' },
    });
    expect(relGraphRes.itemsCount).toBeGreaterThanOrEqual(1);
    expect(relGraphRes.output).toContain('秘密情报交换');

    // 3. inspect_world full modes
    const infoReleaseRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectRoot,
      toolId: 'inspect_world',
      params: { mode: 'info_release' },
    });
    expect(infoReleaseRes.output).toContain('银港封锁令已签署');

    // 4. inspect_plot full modes
    const overviewRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectRoot,
      toolId: 'inspect_plot',
      params: { mode: 'overview' },
    });
    expect(overviewRes.output).toContain('霜海峡战记');

    const decisionsRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectRoot,
      toolId: 'inspect_plot',
      params: { mode: 'decisions' },
    });
    expect(decisionsRes.output).toContain('蒸汽铁甲舰时代科技上限');

    const promiseRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectRoot,
      toolId: 'inspect_plot',
      params: { mode: 'promise' },
    });
    expect(promiseRes.output).toContain('失踪的霜锚密令');

    // 5. search_craft(catalog)
    const craftCatalogRes = await executeDeepInquiryReadonlyRetrievalTool({
      projectPath: projectRoot,
      toolId: 'search_craft',
      params: { mode: 'catalog' },
    });
    expect(craftCatalogRes.ok).toBe(true);
    expect(craftCatalogRes.mode).toBe('catalog');

    // 6. queryDeepInquiryUnifiedRetrievalBundle automatically invokes chokepoints, route_sim, and envelopment_radar!
    const bundle = await queryDeepInquiryUnifiedRetrievalBundle({
      projectPath: projectRoot,
      query: '从北港行军包围铁锚堡的战略路线与咽喉要道分析',
      atlasTopologyParams: {
        fromObjectId: 'obj-north-port',
        toObjectId: 'obj-iron-citadel',
        targetObjectId: 'obj-north-port',
        pursuers: ['obj-iron-citadel'],
      },
    });
    const atlasModes = bundle.results
      .filter((r) => r.toolId === 'inspect_atlas')
      .map((r) => r.mode);
    expect(atlasModes).toContain('read');
    expect(atlasModes).toContain('chokepoints');
    expect(atlasModes).toContain('route_sim');
    expect(atlasModes).toContain('envelopment_radar');
    expect(bundle.formattedMarkdown).toContain('inspect_atlas(chokepoints)');
    expect(bundle.formattedMarkdown).toContain('inspect_atlas(route_sim)');
    expect(bundle.formattedMarkdown).toContain('inspect_atlas(envelopment_radar)');
  });
});
