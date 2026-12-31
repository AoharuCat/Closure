import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  closeProjectSqliteDatabase,
  openProjectSqliteDatabase,
} from '@closure/storage-engine/db/projectDatabase';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  buildUrlCacheKey,
  buildWikiCacheKey,
  listResearchCacheEntries,
  searchResearchCachePool,
  upsertResearchCacheEntry,
} from '../../main/research/researchCachePool';
import {
  SISTER_USER_PROMPT_MAX_BYTES,
  buildSisterColumnarTurnPrompt,
  utf8ByteLength,
} from '@closure/creative-domains/runtime/deepInquiryKvHelpers';
import {
  deepResearchWebAndWikisForInquiry,
  extractFocusedSearchQueries,
  generateNicheLoreQueryVariants,
  setInquirySearchAcquireAdapterForTests,
} from '../../main/runtime/deepInquiry/searchAcquireTools';
import {
  extractSearchFocusAnchors,
  shouldAcceptWebHitForDeepFetch,
} from '@closure/shell-core/runtime/deepInquiry/searchQueryFocus';
import { rmBestEffort } from '../rmBestEffort';

let sqliteUsable = true;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Database = require('better-sqlite3');
  new Database(':memory:').close();
} catch {
  sqliteUsable = false;
}

const LONG_TFR_CARD_QUESTION = [
  '针对《烈焰升腾》(The Fire Rises / TFR) Mod 欧亚线与亚太线世界观考据任务：',
  '请重点梳理世界经济论坛 (World Economic Forum / WEF) 在欧洲线中的技术官僚政变机制、',
  '大亚洲战争 (Great Asian War) 期间东亚防御倡议 (EADI) 与太平洋防御条约组织 (PDTO) 的阵营对抗结构，',
  '以及人工智能治理路线核心角色 Loji 的背景设定与政策树分支。',
  '严禁重复抓取已有美国 2ACW 线缓存与北美派系基础条目；',
  '注意本项目面向公开连载 (public_serialized) 合规红线，所有现实敏感映射须做架空脱敏处理，',
  '并结合本书 S2/V2 阶段内部编号 ARC-20 与 OR-EX-8 伏笔对照检查，',
  '最后请输出完整的 Canon/Fanon 对照表与阵营利益链分析清单（严格只读取证，OR / AND 逻辑分层标注）。',
].join('');

function seedPollutedPlusRealCache(projectDir: string): void {
  const now = Date.now();
  // 2 older real TFR Wiki entries that were previously invisible due to 25-term AND failure
  upsertResearchCacheEntry({
    projectPath: projectDir,
    cacheKey: buildWikiCacheKey('miraheze:thefireriseswiki.miraheze.org', 'World_Economic_Forum'),
    sourceKind: 'deep-inquiry',
    url: 'https://thefireriseswiki.miraheze.org/wiki/World_Economic_Forum',
    title: 'World Economic Forum',
    contentMarkdown:
      '# World Economic Forum\n\nIn The Fire Rises (TFR), the World Economic Forum (WEF) technocratic European Union path emerges after the First European War. '.repeat(
        25,
      ),
    fetchedAtMs: now - 3_600_000,
  });
  upsertResearchCacheEntry({
    projectPath: projectDir,
    cacheKey: buildWikiCacheKey('miraheze:thefireriseswiki.miraheze.org', 'The_Fire_Rises'),
    sourceKind: 'deep-inquiry',
    url: 'https://thefireriseswiki.miraheze.org/wiki/The_Fire_Rises',
    title: 'The Fire Rises',
    contentMarkdown:
      '# The Fire Rises\n\nThe Fire Rises (TFR) is a Hearts of Iron IV total conversion mod covering the Great Asian War, European War, EADI, PDTO, and Loji paths. '.repeat(
        35,
      ),
    fetchedAtMs: now - 3_500_000,
  });

  // 6 newer cross-domain junk entries from a polluted prior run
  const junkEntries: Array<[string, string, string]> = [
    [
      'https://www.google.com/maps/place/Tokyo',
      'Google 地图',
      'Google Maps navigation directions and local business reviews. '.repeat(50),
    ],
    [
      'https://seedfall.example.test/cycle-006',
      '编年史：Seedfall 周期 006',
      'Seedfall 周期 006 独立科幻桌游编年史记录。'.repeat(60),
    ],
    [
      'https://docs.atomicals.xyz/arc-20',
      'Atomicals and ARC-20',
      'Bitcoin Atomicals protocol and ARC-20 colored coin minting guide. '.repeat(90),
    ],
    [
      'https://earthlings.example.test/agenda',
      '工作议程 | Earthlings',
      'Earthlings metaverse community governance agenda and NFT staking. '.repeat(90),
    ],
    [
      'https://www.nero.com/eng/downloads/',
      'Nero Download Center',
      'Download Nero Burning ROM DVD burner and multimedia suite for Windows. '.repeat(15),
    ],
    [
      'https://www.nero.com/eng/support/',
      'Nero Support',
      'Nero customer support serial number activation and installation FAQ. '.repeat(25),
    ],
  ];
  junkEntries.forEach(([url, title, body], idx) => {
    upsertResearchCacheEntry({
      projectPath: projectDir,
      cacheKey: buildUrlCacheKey(url),
      sourceKind: 'deep-inquiry',
      url,
      title,
      contentMarkdown: `# ${title}\n\n${body}`,
      fetchedAtMs: now - 10_000 + idx * 100,
    });
  });
}

describe.skipIf(!sqliteUsable)(
  'DeepInquiry search query purification, cache relevance gate, and web budget fairness',
  () => {
    let tmpRoot: string;
    let projectDir: string;

    beforeEach(() => {
      tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'closure-di-search-gate-'));
      projectDir = path.join(tmpRoot, 'tfr-book');
      mkdirSync(projectDir, { recursive: true });
      allowPath(projectDir);
    });

    afterEach(() => {
      setInquirySearchAcquireAdapterForTests(null);
      try {
        closeProjectSqliteDatabase(projectDir);
      } catch {
        // ignore
      }
      revokePath(projectDir);
      rmBestEffort(tmpRoot);
    });

    it('purifies a 450-char TFR task brief into <= 64-char focused queries without meta-instructions and preserves short queries verbatim', () => {
      expect(LONG_TFR_CARD_QUESTION.length).toBeGreaterThan(220);

      const focused = extractFocusedSearchQueries(LONG_TFR_CARD_QUESTION, 3);
      expect(focused.length).toBeGreaterThanOrEqual(2);
      expect(focused.length).toBeLessThanOrEqual(3);
      for (const q of focused) {
        expect(q.length).toBeLessThanOrEqual(64);
        expect(q).not.toMatch(
          /严禁|2ACW|公开连载|合规红线|public_serialized|S2\/V2|ARC-20|OR-EX-8|Canon|Fanon|对照表|\bOR\b/i,
        );
      }
      const joined = focused.join(' | ');
      expect(joined).toContain('The Fire Rises');
      expect(joined).toContain('World Economic Forum');
      expect(joined).toContain('烈焰升腾');

      const variants = generateNicheLoreQueryVariants(
        LONG_TFR_CARD_QUESTION,
        'niche-lore-archivist',
      );
      expect(variants.length).toBeGreaterThanOrEqual(3);
      for (const v of variants) {
        expect(v.length).toBeLessThan(180);
        expect(v).not.toContain('public_serialized');
        expect(v).not.toContain('ARC-20');
      }

      // Zero-break pass-through for normal short queries (<= 64 chars)
      const shortQuery = '烈焰升腾 Mod 阵营时间线';
      expect(extractFocusedSearchQueries(shortQuery, 3)).toEqual([shortQuery]);
    });

    it('recalls real TFR cache entries on long/multi-term queries while excluding all 6 cross-domain junk rows', () => {
      seedPollutedPlusRealCache(projectDir);

      const hitsFromLong = searchResearchCachePool({
        projectPath: projectDir,
        query: LONG_TFR_CARD_QUESTION,
        limit: 10,
      });
      const titlesFromLong = hitsFromLong.map((h) => h.title);
      expect(titlesFromLong).toEqual(
        expect.arrayContaining(['The Fire Rises', 'World Economic Forum']),
      );
      expect(titlesFromLong).not.toContain('Google 地图');
      expect(titlesFromLong).not.toContain('Atomicals and ARC-20');
      expect(titlesFromLong).not.toContain('Nero Download Center');
      expect(titlesFromLong).not.toContain('Nero Support');
      expect(titlesFromLong).not.toContain('编年史：Seedfall 周期 006');
      expect(titlesFromLong).not.toContain('工作议程 | Earthlings');

      // Short high-precision query still matches cleanly
      const shortHits = searchResearchCachePool({
        projectPath: projectDir,
        query: 'World Economic Forum',
        limit: 5,
      });
      expect(shortHits.map((h) => h.title)).toContain('World Economic Forum');
      expect(shortHits.map((h) => h.title)).not.toContain('Atomicals and ARC-20');
    });

    it('blocks noise hits from deep-fetch and cache persistence, removes blind fallback, and preserves all live articles + Group 3 index within 120 KB prompt', async () => {
      seedPollutedPlusRealCache(projectDir);

      const receivedQueries: string[] = [];
      const fetchedUrls: string[] = [];

      setInquirySearchAcquireAdapterForTests({
        async searchWeb({ query }) {
          receivedQueries.push(query);
          return {
            query,
            queryVariants: [query],
            hits: [
              // 6 real TFR Wiki deep-read candidates
              {
                title: 'Great Asian War',
                url: 'https://thefireriseswiki.miraheze.org/wiki/Great_Asian_War',
                snippet:
                  'The Fire Rises Great Asian War between EADI and PDTO across Asia-Pacific.',
                engines: ['wiki:miraheze'],
                siteId: 'miraheze:thefireriseswiki.miraheze.org',
                wikiTitle: 'Great Asian War',
                sourceKind: 'wiki',
              },
              {
                title: 'Loji',
                url: 'https://thefireriseswiki.miraheze.org/wiki/Loji',
                snippet: 'Loji AI governance path and focus tree branches in The Fire Rises.',
                engines: ['wiki:miraheze'],
                siteId: 'miraheze:thefireriseswiki.miraheze.org',
                wikiTitle: 'Loji',
                sourceKind: 'wiki',
              },
              {
                title: 'East Asian Defense Initiative (EADI)',
                url: 'https://thefireriseswiki.miraheze.org/wiki/EADI',
                snippet: 'EADI faction coalition members and war goals in Great Asian War.',
                engines: ['wiki:miraheze'],
                siteId: 'miraheze:thefireriseswiki.miraheze.org',
                wikiTitle: 'EADI',
                sourceKind: 'wiki',
              },
              {
                title: 'Pacific Defense Treaty Organization (PDTO)',
                url: 'https://thefireriseswiki.miraheze.org/wiki/PDTO',
                snippet:
                  'PDTO naval alliance led by Japan and Australia during the Great Asian War.',
                engines: ['wiki:miraheze'],
                siteId: 'miraheze:thefireriseswiki.miraheze.org',
                wikiTitle: 'PDTO',
                sourceKind: 'wiki',
              },
              {
                title: 'European Union (The Fire Rises)',
                url: 'https://thefireriseswiki.miraheze.org/wiki/European_Union',
                snippet:
                  'World Economic Forum and European Union technocratic restructuring in TFR.',
                engines: ['wiki:miraheze'],
                siteId: 'miraheze:thefireriseswiki.miraheze.org',
                wikiTitle: 'European Union',
                sourceKind: 'wiki',
              },
              {
                title: 'First European War',
                url: 'https://thefireriseswiki.miraheze.org/wiki/First_European_War',
                snippet:
                  'Background conflict leading to World Economic Forum takeover in The Fire Rises.',
                engines: ['wiki:miraheze'],
                siteId: 'miraheze:thefireriseswiki.miraheze.org',
                wikiTitle: 'First European War',
                sourceKind: 'wiki',
              },
              // 4 extra relevant web hits to populate Group 3 index (since maxDeepReadPages = 6)
              ...Array.from({ length: 4 }, (_, i) => ({
                title: `Community Discussion Thread ${i + 1}`,
                url: `https://forum.example.test/tfr-clue-${i + 1}`,
                snippet: `TFR_INDEX_CLUE_${i + 1} player analysis of The Fire Rises events.`,
                engines: ['bing'],
                sourceKind: 'web' as const,
              })),
              // Cross-domain spam & unrelated game sub-wikis that must be blocked from deep-fetch & cache!
              {
                title: '世界观/二十年计划 - 战双帕弥什BWIKI',
                url: 'https://wiki.biligame.com/zspms/世界观/二十年计划',
                snippet: '帕弥什病毒爆发后空中花园的二十年反攻计划记录。',
                engines: ['wiki:bwiki'],
                siteId: 'bwiki',
                wikiTitle: '世界观/二十年计划',
                sourceKind: 'wiki',
              },
              {
                title: '模块:首页时间 - 崩坏星穹铁道BWIKI',
                url: 'https://wiki.biligame.com/sr/模块:首页时间',
                snippet: 'Lua 模块用于计算星穹铁道活动倒计时。',
                engines: ['wiki:bwiki'],
                sourceKind: 'wiki',
              },
              {
                title: 'OR-EX-8 - 明日方舟BWIKI',
                url: 'https://wiki.biligame.com/arknights/OR-EX-8',
                snippet: '叙拉古人活动关卡 OR-EX-8 突袭通关攻略与干员部署。',
                engines: ['wiki:bwiki'],
                sourceKind: 'wiki',
              },
              {
                title: 'Lisa Nail Salon Price List',
                url: 'https://lisanail.vn/price-list',
                snippet: 'Gel manicure and spa pedicure pricing menu in Ho Chi Minh City.',
                engines: ['bing'],
                sourceKind: 'web',
              },
              {
                title: 'NERO Chain Developer Docs',
                url: 'https://docs.nerochain.io/getting-started',
                snippet: 'Deploy smart contracts and pay gas fees on NERO Chain EVM testnet.',
                engines: ['bing'],
                sourceKind: 'web',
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
            markdown:
              `# ${wikiTitle ?? url}\n\nLIVE_TFR_BODY(${wikiTitle}): Detailed lore for The Fire Rises, World Economic Forum, Great Asian War, EADI, PDTO, and Loji. `.repeat(
                45,
              ),
            via: 'mediawiki-fastlane',
          };
        },
      });

      const res = await deepResearchWebAndWikisForInquiry({
        projectPath: projectDir,
        query: LONG_TFR_CARD_QUESTION,
        genrePreset: 'niche-lore-archivist',
        maxDeepReadPages: 6,
      });

      // 1. Outbound search query was purified (<= 64 chars), never raw 450-char brief
      expect(receivedQueries.length).toBe(1);
      expect(receivedQueries[0]!.length).toBeLessThanOrEqual(64);
      expect(receivedQueries[0]!).not.toContain('public_serialized');

      // 2. Cache pool recalled ONLY the 2 real TFR entries; 0 junk entries leaked into Group 1
      expect(res.cachePoolEntries.map((e) => e.title).sort()).toEqual([
        'The Fire Rises',
        'World Economic Forum',
      ]);

      // 3. Noise hits were NEVER fetched and NEVER written to closure_research_cache
      expect(fetchedUrls.length).toBe(6);
      expect(fetchedUrls.some((u) => u.includes('wiki.biligame.com'))).toBe(false);
      expect(fetchedUrls.some((u) => u.includes('lisanail.vn'))).toBe(false);
      expect(fetchedUrls.some((u) => u.includes('nerochain.io'))).toBe(false);

      const allCachedUrls = listResearchCacheEntries({ projectPath: projectDir, limit: 50 }).map(
        (e) => e.url,
      );
      expect(allCachedUrls.some((u) => u.includes('wiki.biligame.com'))).toBe(false);
      expect(allCachedUrls.some((u) => u.includes('lisanail.vn'))).toBe(false);
      expect(allCachedUrls.some((u) => u.includes('nerochain.io'))).toBe(false);

      // 4. End-to-end Sister prompt budgeting: <= 120,000 B, all 6 live TFR articles + Group 3 index visible, 0 junk
      const prompt = buildSisterColumnarTurnPrompt({
        rootQuestion: '烈焰升腾欧亚与亚太线世界观考据',
        cardId: 'card-tfr-1',
        sisterId: 'lore-wiki-synthesizer',
        sisterPersona: '多源百科与亚文化语境官',
        question: LONG_TFR_CARD_QUESTION,
        webEvidenceText: res.formattedMarkdown,
        round: 1,
        maxEvidenceRounds: 4,
        isFinalRound: false,
        toolTraceCount: 1,
      });
      expect(utf8ByteLength(prompt.fullText)).toBeLessThanOrEqual(SISTER_USER_PROMPT_MAX_BYTES);
      expect(prompt.fullText).toContain('World Economic Forum');
      expect(prompt.fullText).toContain('LIVE_TFR_BODY(Great Asian War)');
      expect(prompt.fullText).toContain('LIVE_TFR_BODY(Loji)');
      expect(prompt.fullText).toContain('LIVE_TFR_BODY(EADI)');
      expect(prompt.fullText).toContain('LIVE_TFR_BODY(PDTO)');
      expect(prompt.fullText).toContain('LIVE_TFR_BODY(European Union)');
      expect(prompt.fullText).toContain('LIVE_TFR_BODY(First European War)');
      expect(prompt.fullText).toContain('TFR_INDEX_CLUE_1');
      expect(prompt.fullText).toContain('TFR_INDEX_CLUE_4');
      expect(prompt.fullText).not.toContain('Atomicals and ARC-20');
      expect(prompt.fullText).not.toContain('Nero Download Center');
      expect(prompt.fullText).not.toContain('Google 地图');
      expect(prompt.fullText).not.toContain('战双帕弥什');
    });

    it('returns 0 cachePoolEntries rather than blindly injecting unrelated recent cache rows when no entry matches', async () => {
      // Seed ONLY junk entries (no real matching entries)
      upsertResearchCacheEntry({
        projectPath: projectDir,
        cacheKey: buildUrlCacheKey('https://docs.atomicals.xyz/arc-20'),
        sourceKind: 'deep-inquiry',
        url: 'https://docs.atomicals.xyz/arc-20',
        title: 'Atomicals and ARC-20',
        contentMarkdown: '# Atomicals and ARC-20\n\nBitcoin colored coins.',
      });
      upsertResearchCacheEntry({
        projectPath: projectDir,
        cacheKey: buildUrlCacheKey('https://www.nero.com/eng/downloads/'),
        sourceKind: 'deep-inquiry',
        url: 'https://www.nero.com/eng/downloads/',
        title: 'Nero Download Center',
        contentMarkdown: '# Nero Download Center\n\nCD burning software.',
      });

      setInquirySearchAcquireAdapterForTests({
        async searchWeb({ query }) {
          return { query, queryVariants: [query], hits: [], warnings: [] };
        },
        async fetchCleanMarkdown() {
          return { ok: false, markdown: '', error: 'not-called' };
        },
      });

      const res = await deepResearchWebAndWikisForInquiry({
        projectPath: projectDir,
        query: LONG_TFR_CARD_QUESTION,
        genrePreset: 'niche-lore-archivist',
      });
      expect(res.cachePoolEntries).toEqual([]);
      expect(res.formattedMarkdown).not.toContain('Atomicals');
      expect(res.formattedMarkdown).not.toContain('Nero');
    });

    it('accepts general non-TFR queries (spaceless Chinese, lowercase tech terms, short English names, hyphenated designations) without over-filtering', () => {
      const noTrusted = new Set<string>();

      // 1. Spaceless Chinese historical research (no 9-char verbatim substring in target article)
      const jinyiweiAnchors = extractSearchFocusAnchors('明代锦衣卫组织架构');
      expect(
        shouldAcceptWebHitForDeepFetch(
          {
            title: '锦衣卫 - 维基百科',
            url: 'https://zh.wikipedia.org/wiki/锦衣卫',
            snippet: '锦衣卫为明朝皇帝直属的军事特务机构，负责巡查缉捕与镇抚司刑狱。',
            sourceKind: 'wiki',
          },
          jinyiweiAnchors,
          noTrusted,
        ),
      ).toBe(true);
      expect(
        shouldAcceptWebHitForDeepFetch(
          {
            title: '世界观/二十年计划 - 战双帕弥什BWIKI',
            url: 'https://wiki.biligame.com/zspms/世界观/二十年计划',
            snippet: '帕弥什病毒爆发后空中花园的二十年反攻计划。',
            sourceKind: 'wiki',
          },
          jinyiweiAnchors,
          noTrusted,
        ),
      ).toBe(false);

      const anshiAnchors = extractSearchFocusAnchors('唐朝安史之乱');
      expect(
        shouldAcceptWebHitForDeepFetch(
          {
            title: '安史之乱 - 维基百科',
            url: 'https://zh.wikipedia.org/wiki/安史之乱',
            snippet: '发生于唐朝天宝十四载至宝应元年间的藩镇叛乱。',
            sourceKind: 'wiki',
          },
          anshiAnchors,
          noTrusted,
        ),
      ).toBe(true);

      // 2. Lowercase technical terms & short English names (rust/tokio/async, sqlite/fts5, Lua, Go, AI)
      const tokioAnchors = extractSearchFocusAnchors('rust tokio async 调度原理');
      expect(
        shouldAcceptWebHitForDeepFetch(
          {
            title: 'Async in depth | Tokio',
            url: 'https://tokio.rs/tokio/tutorial/async',
            snippet: 'Work-stealing Rust async runtime scheduler in Tokio.',
            sourceKind: 'web',
          },
          tokioAnchors,
          noTrusted,
        ),
      ).toBe(true);

      const sqliteAnchors = extractSearchFocusAnchors('sqlite fts5 索引');
      expect(
        shouldAcceptWebHitForDeepFetch(
          {
            title: 'SQLite FTS5 Extension',
            url: 'https://www.sqlite.org/fts5.html',
            snippet: 'Full-text search virtual table module with trigram tokenizer.',
            sourceKind: 'web',
          },
          sqliteAnchors,
          noTrusted,
        ),
      ).toBe(true);

      const luaAnchors = extractSearchFocusAnchors('Lua 协程机制');
      expect(
        shouldAcceptWebHitForDeepFetch(
          {
            title: 'Programming in Lua : 9.1 Coroutine Basics',
            url: 'https://www.lua.org/pil/9.1.html',
            snippet: 'Lua provides asymmetric coroutines for cooperative multitasking.',
            sourceKind: 'web',
          },
          luaAnchors,
          noTrusted,
        ),
      ).toBe(true);

      const goAiAnchors = extractSearchFocusAnchors('Go AI 推理并发');
      expect(
        shouldAcceptWebHitForDeepFetch(
          {
            title: 'Effective Go - Concurrency',
            url: 'https://go.dev/doc/effective_go',
            snippet: 'Goroutines and channels in Go for high-throughput AI serving.',
            sourceKind: 'web',
          },
          goAiAnchors,
          noTrusted,
        ),
      ).toBe(true);
      // Word-boundary guard: `go`/`ai` must NOT falsely match Google Maps or lisanail
      expect(
        shouldAcceptWebHitForDeepFetch(
          {
            title: 'Lisa Nail Salon',
            url: 'https://lisanail.vn/pricing',
            snippet: 'Best nail art salon.',
            sourceKind: 'web',
          },
          goAiAnchors,
          noTrusted,
        ),
      ).toBe(false);

      // 3. Hyphenated proper nouns / sci-fi & military & tech designations (never stripped as internal IDs)
      const scpAnchors = extractSearchFocusAnchors('SCP-173 收容措施与异常性质');
      expect(
        shouldAcceptWebHitForDeepFetch(
          {
            title: 'SCP-173 - SCP Foundation',
            url: 'https://scp-wiki.wikidot.com/scp-173',
            snippet: 'Object Class: Euclid. Concrete statue that moves when unobserved.',
            sourceKind: 'web',
          },
          scpAnchors,
          noTrusted,
        ),
      ).toBe(true);

      const mechaAnchors = extractSearchFocusAnchors('EVA-01 与 RX-78-2 装甲设定');
      expect(
        shouldAcceptWebHitForDeepFetch(
          {
            title: 'RX-78-2 Gundam',
            url: 'https://gundam.fandom.com/wiki/RX-78-2_Gundam',
            snippet: 'Luna Titanium alloy armor specification for the RX-78-2.',
            sourceKind: 'wiki',
          },
          mechaAnchors,
          noTrusted,
        ),
      ).toBe(true);

      const techCodeAnchors = extractSearchFocusAnchors(
        'AK-47 导气结构与 GPT-4 UTF-8 SHA-256 哈希实现',
      );
      expect(techCodeAnchors.rawTokens).toEqual(
        expect.arrayContaining(['AK-47', 'GPT-4', 'UTF-8', 'SHA-256']),
      );
    });

    it('recalls cache entries for spaceless long Chinese queries (>24 chars) and for mixed short+long queries when FTS5 table is unavailable', () => {
      upsertResearchCacheEntry({
        projectPath: projectDir,
        cacheKey: buildUrlCacheKey('https://zh.wikipedia.org/wiki/锦衣卫'),
        sourceKind: 'wiki',
        url: 'https://zh.wikipedia.org/wiki/锦衣卫',
        title: '锦衣卫',
        contentMarkdown: '# 锦衣卫\n\n明朝皇帝直属军事特务机构，掌管诏狱、北镇抚司与巡察缉捕职能。',
      });
      upsertResearchCacheEntry({
        projectPath: projectDir,
        cacheKey: buildUrlCacheKey('https://tokio.rs/tokio/tutorial/async'),
        sourceKind: 'web',
        url: 'https://tokio.rs/tokio/tutorial/async',
        title: 'Tokio Async Runtime',
        contentMarkdown: '# Tokio\n\nRust Tokio multi-threaded work-stealing async runtime.',
      });

      // 1. Spaceless long Chinese query (> 24 chars, 0 ASCII spaces) must fall through to OR + sub-term recall
      const spacelessLongCjk =
        '请系统考据明代锦衣卫北镇抚司与诏狱刑讯权限及东厂西厂之间的制衡关系与历史演变过程';
      expect(spacelessLongCjk.includes(' ')).toBe(false);
      expect(spacelessLongCjk.length).toBeGreaterThan(24);
      const cjkHits = searchResearchCachePool({
        projectPath: projectDir,
        query: spacelessLongCjk,
        limit: 5,
      });
      expect(cjkHits.map((h) => h.title)).toContain('锦衣卫');

      // 2. When FTS5 table is absent (hasFts=false), mixed 2-char + long-term query must NOT drop long terms
      const db = openProjectSqliteDatabase(projectDir);
      db.exec('DROP TABLE closure_research_cache_fts');
      const noFtsHits = searchResearchCachePool({
        projectPath: projectDir,
        query: 'Go Rust Tokio Runtime 异步调度架构深入解析',
        limit: 5,
      });
      expect(noFtsHits.map((h) => h.title)).toContain('Tokio Async Runtime');
    });
  },
);
