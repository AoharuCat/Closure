import { describe, expect, it } from 'vitest';
import {
  SISTER_DYNAMIC_TAIL_RESERVE_BYTES,
  SISTER_PAGE_EVIDENCE_MAX_BYTES,
  SISTER_UNIFIED_BUNDLE_MAX_BYTES,
  SISTER_USER_PROMPT_MAX_BYTES,
  SISTER_WEB_EVIDENCE_MAX_BYTES,
  SISTER_WEB_SOURCE_MAX_BYTES,
  budgetPageEvidenceSnippets,
  budgetUnifiedBundleMarkdown,
  budgetWebEvidenceText,
  buildSisterColumnarTurnPrompt,
  stripWebBoilerplateTail,
  truncateUtf8WithNotice,
  utf8ByteLength,
} from '@closure/creative-domains/runtime/deepInquiryKvHelpers';
import { sliceUtf8Safe } from '@closure/creative-domains/runtime/deepInquiry/sisterPromptUtf8';

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

const TOP_LEVEL_SECTION_RE =
  /\n## (?:根问题|本卡专属追问|小说现有上下文与认知门禁|开放矛盾|统一只读检索补充视野|本地材料双页标摘录|外部多源考据线索|Sister Investigation Stable Catalog|Sister Round Telemetry)/;

function extractSection(fullText: string, heading: string): string {
  const start = fullText.indexOf(heading);
  if (start < 0) return '';
  const bodyStart = start + heading.length;
  const rest = fullText.slice(bodyStart);
  const nextH2 = rest.search(TOP_LEVEL_SECTION_RE);
  return (nextH2 >= 0 ? rest.slice(0, nextH2) : rest).trim();
}

function extractJsonBlockAfterHeading(fullText: string, heading: string): unknown {
  const section = extractSection(fullText, heading);
  const match = /```json\n([\s\S]*?)\n```/.exec(section);
  if (!match?.[1]) throw new Error(`Missing JSON block after ${heading}`);
  return JSON.parse(match[1]);
}

describe('DeepInquiry Sister prompt UTF-8 byte budget & deduplication (conv=2477 regression)', () => {
  it('caps a >230 KB conv=2477-style overloaded input strictly <= 120,000 B UTF-8 while preserving all core sections, anchors, URLs, and valid JSON', () => {
    const rootQuestion = '梳理铁幕阵营格局、海权补给咽喉与各方核心筹码（CORE_ROOT_SENTINEL）';
    const question =
      '围绕 wb-factions-stakes 拆解北方联盟与南方舰队的战略底牌与妥协红线（CORE_CARD_QUESTION_SENTINEL）';
    const novelContextMarkdown = [
      '> **时态 H 闸已启用**：截止章节 `ep06`（已拦截后续章节剧透 4 处）',
      '> **NWM 认知隔离已启用**：当前视角 `林澈`（已隔离他者隐情/作者底牌 3 处）',
      '- **[canon] 北港协定**：霜海峡关税由三方共管，严禁单方面封锁航道（CORE_NOVEL_CTX_SENTINEL）。',
    ].join('\n');
    const openContradictionsMarkdown =
      '- **[C-01 未决矛盾]** 南方舰队宣称煤栈存量仅够十日，但账本记录显示北港秘密调拨了双倍燃料（CORE_CONTRADICTION_SENTINEL）。';

    // 1. >60 KB unified retrieval bundle with 8+ large craft guides (including duplicate docId/titles & repeated boilerplate headings)
    const repeatedDriveBody =
      '题材核心驱动力在于高压稀缺资源争夺、多方情报博弈与不可逆代价的层层递进。'.repeat(55);
    const repeatedHookBody =
      '前三章必须抛出硬冲突钩子、明确主角不可退让的利益锚点并给出即时反馈。'.repeat(55);
    const craftEntries: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const dupIndex = i <= 3 ? 1 : i;
      craftEntries.push(
        [
          `- **[craft:genre] 历史架空地缘博弈指南-${dupIndex}**（docId=craft-geo-${dupIndex}）：# 历史架空地缘博弈指南-${dupIndex}`,
          '## 这个题材靠什么驱动',
          repeatedDriveBody,
          '## 黄金三章钩子与开局切法',
          repeatedHookBody,
          `独特补充段落-${i}：` + '海权咽喉与财政动员约束决定战役纵深。'.repeat(30),
        ].join('\n'),
      );
    }
    const unifiedBundleMarkdown = [
      '### recall_story(search)',
      '- **[setting:faction-north]** 北方联盟掌握霜海峡冰港与蒸汽机车干线（STORY_CANON_KEEP_1）。',
      '### inspect_world(bundle)',
      '- **[world_state:fuel]** 冬季煤栈配额已进入战时管制（STORY_CANON_KEEP_2）。',
      '### search_craft(all)',
      ...craftEntries,
    ].join('\n\n');
    expect(utf8ByteLength(unifiedBundleMarkdown)).toBeGreaterThan(60_000);

    // 2. >50 KB local material dual-page snippets (ordered by priority, with duplicate page hit)
    const pageEvidenceSnippets: string[] = [];
    for (let i = 1; i <= 14; i += 1) {
      const snippetBody =
        `第 ${i} 份优先级材料正文：北港货单记录铁锚舰队在冬至前夕增调煤轮与护航炮艇。`.repeat(38);
      pageEvidenceSnippets.push(
        `[docId=mat-fleet-${i} | 标题=铁锚舰队档案-${i}]\n[物理 p.${i} / 印刷 p.${i} · 第${i}节 补给与阵营]\n${snippetBody}`,
      );
      if (i === 1) {
        // Exact duplicate of highest-priority page hit should be deduplicated
        pageEvidenceSnippets.push(pageEvidenceSnippets[0]!);
      }
    }
    expect(utf8ByteLength(pageEvidenceSnippets.join('\n\n'))).toBeGreaterThan(50_000);

    // 3. >120 KB multi-source external web research (Wiki + 15 KB External Links + RF page + Sci-Fi page + 25 KB focus IDs)
    const wikiExternalLinks =
      '## 外部链接\n' +
      Array.from(
        { length: 180 },
        (_, idx) =>
          `* [维基外部冗余链接-${idx}](https://external.example.test/link-${idx}) — 导航存档`,
      ).join('\n') +
      '\n\n## 参见\n* [无关参见条目A](https://zh.wikipedia.org/wiki/A)\n';
    const wikiSource = [
      '#### [北方海权条约](https://zh.wikipedia.org/wiki/Northern_Naval_Treaty)（来源：wiki/zhwiki，共 22000 字）',
      '高信息密度核心史实：1922年条约限定主力舰吨位比例并划定海峡中立区（WIKI_CORE_FACT_KEEP）。'.repeat(
        18,
      ),
      wikiExternalLinks,
    ].join('\n');

    const englishWikiSource = [
      '#### [Coal Logistics in Naval Warfare](https://en.wikipedia.org/wiki/Coal_logistics)（实时深读/wiki）',
      'Core high-density logistics analysis of coaling stations and cruiser range (EN_WIKI_FACT_KEEP). '.repeat(
        25,
      ),
      '## External Links\n' +
        Array.from(
          { length: 140 },
          (_, idx) => `- [External reference ${idx}](https://ref.example.test/${idx})`,
        ).join('\n'),
    ].join('\n');

    const rfIrrelevantPage = [
      '#### [RF Impedance Matching Guide](https://rf.example.test/smith-chart)（实时深读/web-fetch）',
      'Smith chart antenna impedance matching table and coaxial waveguide formulas. '.repeat(260),
    ].join('\n');

    const scifiIrrelevantPage = [
      '#### [Galactic Dyson Sphere Lore](https://scifi.example.test/dyson)（实时深读/web-fetch）',
      'Hyperdrive corridor orbital ring megastructure encyclopedia lore text. '.repeat(230),
    ].join('\n');

    const rawFocusIdList = [
      '#### [HOI4 National Focus Raw ID Dump](https://mod.example.test/focus-ids)（实时深读/web-fetch）',
      Array.from(
        { length: 650 },
        (_, idx) => `focus_id = NORTH_FACTION_RAW_FOCUS_TREE_NODE_${String(idx).padStart(4, '0')}`,
      ).join('\n'),
    ].join('\n');

    const extraSources = Array.from({ length: 6 }, (_, idx) =>
      [
        `#### [海权与封锁案例-${idx + 1}](https://hist.example.test/case-${idx + 1})（实时深读/web-fetch）`,
        `海权封锁案例 ${idx + 1} 的补给线与保险费率波动分析。`.repeat(140),
      ].join('\n'),
    );

    const webEvidenceText = [
      '### 本项目考据缓存池命中（跨重启复用，零重复联网）',
      wikiSource,
      englishWikiSource,
      '### 真联网 Wiki 与权威网页全文深读（已自动沉淀进本项目考据缓存池）',
      // Duplicate URL of wikiSource should be deduplicated
      wikiSource,
      rfIrrelevantPage,
      scifiIrrelevantPage,
      rawFocusIdList,
      ...extraSources,
      '### 其余多源检索线索索引',
      ...Array.from(
        { length: 20 },
        (_, idx) =>
          `- [补充索引条目-${idx}](https://index.example.test/item-${idx}) [wiki]：关于舰队补给与联盟筹码的简短线索。`,
      ),
    ].join('\n\n');
    expect(utf8ByteLength(webEvidenceText)).toBeGreaterThan(120_000);

    const rawTotalBytes =
      utf8ByteLength(rootQuestion) +
      utf8ByteLength(question) +
      utf8ByteLength(novelContextMarkdown) +
      utf8ByteLength(openContradictionsMarkdown) +
      utf8ByteLength(unifiedBundleMarkdown) +
      utf8ByteLength(pageEvidenceSnippets.join('\n\n')) +
      utf8ByteLength(webEvidenceText);
    expect(rawTotalBytes).toBeGreaterThan(230_000);

    const result = buildSisterColumnarTurnPrompt({
      rootQuestion,
      cardId: 'card-wb-factions-stakes',
      sisterId: 'wb-factions-stakes',
      sisterPersona: '阵营筹码与地缘博弈专家',
      question,
      novelContextMarkdown,
      openContradictionsMarkdown,
      unifiedBundleLabel: 'recall_story, inspect_world, search_craft',
      unifiedBundleMarkdown,
      pageEvidenceSnippets,
      webEvidenceText,
      round: 1,
      maxEvidenceRounds: 4,
      isFinalRound: false,
      toolTraceCount: 6,
      roundTranscriptParts: [],
    });

    // Hard UTF-8 byte ceiling <= 120,000 B (well below 180 KB AGY ACP limit)
    expect(utf8ByteLength(result.fullText)).toBeLessThanOrEqual(SISTER_USER_PROMPT_MAX_BYTES);
    expect(utf8ByteLength(result.stablePrefix)).toBeLessThanOrEqual(
      SISTER_USER_PROMPT_MAX_BYTES - SISTER_DYNAMIC_TAIL_RESERVE_BYTES,
    );

    // 100% preservation of all core sections
    expect(result.fullText).toContain(rootQuestion);
    expect(result.fullText).toContain(question);
    expect(result.fullText).toContain(novelContextMarkdown);
    expect(result.fullText).toContain('## 开放矛盾');
    expect(result.fullText).toContain(openContradictionsMarkdown);

    // Valid structured JSON blocks for Catalog & Telemetry
    const catalogJson = extractJsonBlockAfterHeading(
      result.fullText,
      '## Sister Investigation Stable Catalog',
    ) as { items: Array<{ id: string; sisterId: string; sisterPersona: string }> };
    expect(catalogJson.items).toEqual([
      {
        id: 'card-wb-factions-stakes',
        sisterId: 'wb-factions-stakes',
        sisterPersona: '阵营筹码与地缘博弈专家',
      },
    ]);
    const telemetryJson = extractJsonBlockAfterHeading(
      result.fullText,
      '## Sister Round Telemetry (Index-Aligned)',
    ) as { scalars: { round: number; maxEvidenceRounds: number; isFinalRound: boolean } };
    expect(telemetryJson.scalars).toEqual({
      round: 1,
      maxEvidenceRounds: 4,
      isFinalRound: false,
    });

    // Section-level budget & quality assertions
    const unifiedSection = extractSection(
      result.fullText,
      '## 统一只读检索补充视野（recall_story, inspect_world, search_craft）',
    );
    expect(utf8ByteLength(unifiedSection)).toBeLessThanOrEqual(SISTER_UNIFIED_BUNDLE_MAX_BYTES);
    expect(unifiedSection).toContain('STORY_CANON_KEEP_1');
    expect(unifiedSection).toContain('STORY_CANON_KEEP_2');
    // Duplicate craft-geo-1 entries must be deduplicated
    expect(unifiedSection.match(/docId=craft-geo-1\b/g)?.length ?? 0).toBeLessThanOrEqual(1);
    expect(unifiedSection).toContain('已按预算');

    const pageSection = extractSection(result.fullText, '## 本地材料双页标摘录');
    expect(utf8ByteLength(pageSection)).toBeLessThanOrEqual(SISTER_PAGE_EVIDENCE_MAX_BYTES);
    // Highest-priority snippet and dual-page citation anchor must be preserved intact
    expect(pageSection).toContain('[docId=mat-fleet-1 | 标题=铁锚舰队档案-1]');
    expect(pageSection).toContain('[物理 p.1 / 印刷 p.1 · 第1节 补给与阵营]');
    expect(pageSection.match(/\[docId=mat-fleet-1\b/g)?.length).toBe(1);

    const webSection = extractSection(result.fullText, '## 外部多源考据线索');
    expect(utf8ByteLength(webSection)).toBeLessThanOrEqual(SISTER_WEB_EVIDENCE_MAX_BYTES);
    expect(webSection).toContain(
      '#### [北方海权条约](https://zh.wikipedia.org/wiki/Northern_Naval_Treaty)',
    );
    expect(webSection).toContain('WIKI_CORE_FACT_KEEP');
    expect(webSection).toContain('EN_WIKI_FACT_KEEP');
    // Boilerplate tails stripped completely
    expect(webSection).not.toContain('维基外部冗余链接-');
    expect(webSection).not.toContain('External reference 0');
    expect(webSection).not.toContain('无关参见条目A');
    // Duplicate URL deduplicated
    expect(
      webSection.match(/https:\/\/zh\.wikipedia\.org\/wiki\/Northern_Naval_Treaty/g)?.length,
    ).toBe(1);
    // Every individual source block stays <= per-source cap
    const webSources = webSection.split(/\n(?=####\s+)/).filter((s) => s.startsWith('#### '));
    expect(webSources.length).toBeGreaterThanOrEqual(3);
    for (const src of webSources) {
      const cleanSrc = src
        .split(/\n\n### /)[0]!
        .split(/\n\n…\[已按预算省略余下/)[0]!
        .trim();
      expect(utf8ByteLength(cleanSrc)).toBeLessThanOrEqual(SISTER_WEB_SOURCE_MAX_BYTES);
    }

    // Zero mojibake or broken surrogate pairs
    expect(result.fullText).not.toContain('\uFFFD');
    expect(hasLoneSurrogate(result.fullText)).toBe(false);
  });

  it('keeps stablePrefix byte-identical across rounds and enforces <= 120,000 B even with heavy multi-round transcripts', () => {
    const sharedBase = {
      rootQuestion: '多轮深挖核心问题',
      cardId: 'card-kv-multi',
      sisterId: 'wb-factions-stakes',
      sisterPersona: '阵营筹码专家',
      question: '核验煤栈账本与海峡关税条款',
      novelContextMarkdown: '第一章到第五章已知公理。'.repeat(20),
      unifiedBundleMarkdown:
        '### search_craft(all)\n' + '- **[craft:plot] 反转结构**：' + '节奏设计要点。'.repeat(1200),
      pageEvidenceSnippets: Array.from(
        { length: 12 },
        (_, i) =>
          `[docId=doc-${i} | 标题=档案${i}]\n[物理 p.${i + 1} / 印刷 p.${i + 1}]\n` +
          `重要航运记录${i}。`.repeat(400),
      ),
      webEvidenceText:
        '### 真联网 Wiki 与权威网页全文深读\n' +
        Array.from(
          { length: 8 },
          (_, i) =>
            `#### [来源-${i}](https://example.test/src-${i})\n` +
            `高密度考据正文${i}。`.repeat(500),
        ).join('\n\n'),
      maxEvidenceRounds: 5,
    };

    const r1 = buildSisterColumnarTurnPrompt({
      ...sharedBase,
      round: 1,
      isFinalRound: false,
      toolTraceCount: 0,
      roundTranscriptParts: [],
    });

    const heavyTranscripts = Array.from(
      { length: 5 },
      (_, i) =>
        `### [第 ${i + 1} 轮 · doc_read]\n` +
        `ROUND_${i + 1}_OBSERVATION_MARKER：` +
        `第 ${i + 1} 轮工具返回的长段实证摘录内容。`.repeat(300),
    );
    const r5 = buildSisterColumnarTurnPrompt({
      ...sharedBase,
      round: 5,
      isFinalRound: true,
      toolTraceCount: 8,
      steerSection: '## 作者实时补充指令（最高优先级，必须吸收回应）\n- [focus] 重点核查北港煤栈',
      roundTranscriptParts: heavyTranscripts,
    });

    expect(r1.stablePrefix).toBe(r5.stablePrefix);
    expect(r5.fullText.startsWith(r1.stablePrefix)).toBe(true);
    expect(utf8ByteLength(r5.fullText)).toBeLessThanOrEqual(SISTER_USER_PROMPT_MAX_BYTES);
    expect(r5.dynamicTail).toContain('重点核查北港煤栈');
    expect(r5.dynamicTail).toContain('ROUND_5_OBSERVATION_MARKER');
    expect(r5.dynamicTail).toContain('末轮收束强制令');
    expect(r5.fullText).not.toContain('\uFFFD');
    expect(hasLoneSurrogate(r5.fullText)).toBe(false);
  });

  it('proportionally shrinks variable blocks via water-filling when core context itself is very large', () => {
    const hugeCoreNovelCtx = '核心设定与认知门禁基线事实：'.repeat(1_200); // ~46 KB
    const openContra = '关键开放矛盾：北港与南港账目差额三万吨（MUST_KEEP_CONTRA）。';

    const res = buildSisterColumnarTurnPrompt({
      rootQuestion: '超大核心上下文下的硬上限验证',
      cardId: 'card-waterfill',
      sisterId: 'wb-factions-stakes',
      sisterPersona: '阵营筹码专家',
      question: '验证核心完整保留且总字节不超 120 KB',
      novelContextMarkdown: hugeCoreNovelCtx,
      openContradictionsMarkdown: openContra,
      unifiedBundleMarkdown:
        '### recall_story(search)\n' + '- **[entry]** 检索条目。'.repeat(2_000),
      pageEvidenceSnippets: Array.from(
        { length: 10 },
        (_, i) =>
          `[docId=m-${i} | 标题=材料${i}]\n[物理 p.1 / 印刷 p.1]\n` + '摘录正文。'.repeat(600),
      ),
      webEvidenceText:
        '### 真联网 Wiki 与权威网页全文深读\n' +
        Array.from(
          { length: 8 },
          (_, i) => `#### [条目${i}](https://example.test/wf-${i})\n` + '考据正文。'.repeat(600),
        ).join('\n\n'),
      round: 1,
      maxEvidenceRounds: 4,
      isFinalRound: false,
      toolTraceCount: 0,
    });

    expect(utf8ByteLength(res.fullText)).toBeLessThanOrEqual(SISTER_USER_PROMPT_MAX_BYTES);
    expect(res.fullText).toContain(hugeCoreNovelCtx);
    expect(res.fullText).toContain(openContra);
    expect(res.fullText).not.toContain('\uFFFD');
    expect(hasLoneSurrogate(res.fullText)).toBe(false);
  });

  it('never splits UTF-8 sequences or UTF-16 surrogate pairs across any byte boundary', () => {
    const mixed = 'A🎭中🌙文🚀𠀀B🎭北港条约𠀀C🌙测试🚀';
    const fullBytes = utf8ByteLength(mixed);
    for (let maxBytes = 0; maxBytes <= fullBytes + 4; maxBytes += 1) {
      const sliced = sliceUtf8Safe(mixed, maxBytes);
      expect(utf8ByteLength(sliced)).toBeLessThanOrEqual(maxBytes);
      expect(sliced).not.toContain('\uFFFD');
      expect(hasLoneSurrogate(sliced)).toBe(false);

      const truncated = truncateUtf8WithNotice(mixed, maxBytes);
      expect(utf8ByteLength(truncated)).toBeLessThanOrEqual(maxBytes);
      expect(truncated).not.toContain('\uFFFD');
      expect(hasLoneSurrogate(truncated)).toBe(false);
    }
  });

  it('strips Wiki boilerplate tails while preserving fenced code blocks and small normal inputs verbatim', () => {
    const sample = [
      '核心背景说明。',
      '```markdown',
      '## 外部链接',
      '代码块里的示例标题不应被剥离。',
      '```',
      '## 正文细节',
      '真实史料内容。',
      '## 外部链接 [编辑]',
      '* [垃圾外链](https://junk.example.test)',
      '## See also',
      '* Unrelated topic',
      '## 参考文献',
      '1. Footnote spam',
    ].join('\n');

    const cleaned = stripWebBoilerplateTail(sample);
    expect(cleaned).toContain('代码块里的示例标题不应被剥离');
    expect(cleaned).toContain('真实史料内容');
    expect(cleaned).not.toContain('垃圾外链');
    expect(cleaned).not.toContain('Unrelated topic');
    expect(cleaned).not.toContain('Footnote spam');

    // Small normal inputs pass through cleanly without truncation notices
    const smallUnified = '### recall_story(search)\n- **[setting]** 雾港灯塔守夜人名录。';
    expect(budgetUnifiedBundleMarkdown(smallUnified)).toBe(smallUnified);
    const smallPages = ['[docId=doc-1 | 标题=灯塔日志]\n[物理 p.2 / 印刷 p.2]\n三点整潮汐退去。'];
    expect(budgetPageEvidenceSnippets(smallPages)).toBe(smallPages[0]);
    const smallWeb =
      '### 真联网 Wiki 与权威网页全文深读\n#### [灯塔史](https://wiki.example.test/lighthouse)\n建于1890年。';
    expect(budgetWebEvidenceText(smallWeb)).toBe(smallWeb);
  });

  it('keeps internal ### and #### Wiki subheadings inside their parent source (<= 6,500 B), deduplicates full duplicate URLs, and strips nested ### under ## 外部链接', () => {
    const richWikiArticle = [
      '#### [雾港条约全史](https://zh.wikipedia.org/wiki/Fogport_Treaty)（来源：wiki/zhwiki，共 28000 字）',
      '引言：雾港条约奠定了南北海峡的贸易格局（FIRST_SOURCE_INTRO）。',
      '### 第一节 条约签定背景',
      '1921 年冬至前夕，三方代表在雾港灯塔签署停战备忘录（INTERNAL_H3_BODY_1）。'.repeat(65),
      '#### 1.1 关税细则子表',
      '煤炭与钢铁过境税率按吨位阶梯递减（INTERNAL_H4_BODY_1）。'.repeat(70),
      '### 第二节 军舰吨位限制',
      '主力舰排水量上限与巡洋舰护航编组细则（INTERNAL_H3_BODY_2）。'.repeat(65),
      '### 第三节 战后履约争议',
      '北方联盟在冬季封冻期增设补给栈引发抗议（INTERNAL_H3_BODY_3）。'.repeat(65),
      '## 外部链接',
      '### 官方档案链接',
      Array.from(
        { length: 80 },
        (_, i) => `* [官方档案冗余外链-${i}](https://archive.spam.test/doc-${i})`,
      ).join('\n'),
    ].join('\n');

    const secondValidSource = [
      '#### [Coaling Stations of the North Sea](https://en.wikipedia.org/wiki/Second_Valid_Source)（实时深读/wiki）',
      'Second independent authoritative source covering winter coaling depots (SECOND_SOURCE_MUST_SURVIVE). '.repeat(
        20,
      ),
    ].join('\n');

    const webInput = [
      '### 本项目考据缓存池命中（跨重启复用，零重复联网）',
      richWikiArticle,
      '### 真联网 Wiki 与权威网页全文深读（已自动沉淀进本项目考据缓存池）',
      richWikiArticle,
      secondValidSource,
    ].join('\n\n');

    const budgeted = budgetWebEvidenceText(webInput, SISTER_WEB_EVIDENCE_MAX_BYTES);
    expect(utf8ByteLength(budgeted)).toBeLessThanOrEqual(SISTER_WEB_EVIDENCE_MAX_BYTES);

    // Second valid source must NOT be crowded out by the first article's internal ###/#### headings
    expect(budgeted).toContain('SECOND_SOURCE_MUST_SURVIVE');
    expect(budgeted).toContain('https://en.wikipedia.org/wiki/Second_Valid_Source');

    // Duplicate URL in the second group must be fully deduplicated (including its internal ### subsections)
    expect(budgeted.match(/https:\/\/zh\.wikipedia\.org\/wiki\/Fogport_Treaty/g)?.length).toBe(1);
    expect(budgeted.match(/FIRST_SOURCE_INTRO/g)?.length).toBe(1);
    expect(budgeted.match(/### 第一节 条约签定背景/g)?.length ?? 0).toBeLessThanOrEqual(1);

    // Nested ### 官方档案链接 under ## 外部链接 must be completely stripped
    expect(budgeted).not.toContain('官方档案链接');
    expect(budgeted).not.toContain('官方档案冗余外链-');

    // Every individual URL-headed source stays strictly <= 6,500 B even with internal ### and #### headings
    const urlSources = budgeted
      .split(/\n(?=####\s+\[[^\]]+\]\(https?:\/\/)/)
      .filter((s) => /^####\s+\[[^\]]+\]\(https?:\/\//.test(s));
    expect(urlSources.length).toBe(2);
    for (const src of urlSources) {
      const cleanSrc = src
        .split(/\n\n### /)[0]!
        .split(/\n\n…\[已按预算省略余下/)[0]!
        .trim();
      expect(utf8ByteLength(cleanSrc)).toBeLessThanOrEqual(SISTER_WEB_SOURCE_MAX_BYTES);
    }
  });

  it('keeps internal ### subheadings inside search_craft(all) under craft share cap (Math.min 55%) without reordering ahead of search_craft', () => {
    const repeatedBoilerplate =
      '题材核心驱动力在于资源稀缺、阵营博弈与高风险抉择的持续升级（REPEAT_CRAFT_BOILERPLATE）。'.repeat(
        10,
      );
    const craftItems = Array.from({ length: 6 }, (_, idx) =>
      [
        `- **[craft:kaogu] 考据与题材指南-${idx + 1}**（docId=craft-h3-${idx + 1}）：# 考据与题材指南-${idx + 1}`,
        '## 这个题材靠什么驱动',
        repeatedBoilerplate,
        `### ${idx + 1}. 年代、历法与计时制度`,
        `第 ${idx + 1} 篇实操细则：核对历法换算、潮汐周期与电报延迟，避免现代时间观穿帮。`.repeat(
          35,
        ),
      ].join('\n'),
    );

    const unifiedInput = [
      '### recall_story(search)',
      '- **[canon:north-port]** 北港冬至封航前夕仅剩两艘破冰煤轮（CANON_STORY_MUST_COME_FIRST）。',
      '### search_craft(all)',
      ...craftItems,
    ].join('\n\n');

    const budgetedDefault = budgetUnifiedBundleMarkdown(
      unifiedInput,
      SISTER_UNIFIED_BUNDLE_MAX_BYTES,
    );
    expect(utf8ByteLength(budgetedDefault)).toBeLessThanOrEqual(SISTER_UNIFIED_BUNDLE_MAX_BYTES);

    const idxRecall = budgetedDefault.indexOf('### recall_story(search)');
    const idxCraft = budgetedDefault.indexOf('### search_craft(all)');
    const idxInternalH3 = budgetedDefault.indexOf('### 1. 年代、历法与计时制度');
    expect(idxRecall).toBeGreaterThanOrEqual(0);
    expect(idxCraft).toBeGreaterThan(idxRecall);
    if (idxInternalH3 >= 0) {
      expect(idxInternalH3).toBeGreaterThan(idxCraft);
    }

    // Craft section must respect Math.min(14_000, floor(26_000 * 0.55)) = 14_000 B
    const craftSliceDefault = budgetedDefault
      .slice(idxCraft)
      .split(/\n\n…\[已按预算/)[0]!
      .trim();
    expect(utf8ByteLength(craftSliceDefault)).toBeLessThanOrEqual(14_000);

    // Repeated ## 这个题材靠什么驱动 boilerplate must be deduplicated across craft entries
    expect(budgetedDefault.match(/REPEAT_CRAFT_BOILERPLATE/g)?.length).toBeLessThanOrEqual(10);

    // Under tightened water-filling budget (12,000 B), craft must enforce floor(12,000 * 0.55) = 6,600 B
    const budgetedWaterfill = budgetUnifiedBundleMarkdown(unifiedInput, 12_000);
    expect(utf8ByteLength(budgetedWaterfill)).toBeLessThanOrEqual(12_000);
    const idxCraftTight = budgetedWaterfill.indexOf('### search_craft(all)');
    expect(idxCraftTight).toBeGreaterThan(0);
    const craftSliceTight = budgetedWaterfill
      .slice(idxCraftTight)
      .split(/\n\n…\[已按预算/)[0]!
      .trim();
    expect(utf8ByteLength(craftSliceTight)).toBeLessThanOrEqual(Math.floor(12_000 * 0.55));
  });

  it('protects Group 2 live deep-reads (~58%+) and Group 3 index reserve against greedy Group 1 cache saturation', () => {
    const cacheEntries = Array.from({ length: 6 }, (_, i) =>
      [
        `#### [缓存条目-${i + 1}](https://cache.example.test/item-${i + 1})（来源：deep-inquiry，共 12000 字）`,
        `缓存正文-${i + 1}：历史考据档案段落内容。`.repeat(140),
      ].join('\n'),
    );
    const livePages = Array.from({ length: 6 }, (_, i) =>
      [
        `#### [实抓精读-${i + 1}](https://thefireriseswiki.miraheze.org/wiki/Live_Article_${i + 1})（实时深读/mediawiki）`,
        `LIVE_ARTICLE_MARKER_${i + 1}：真联网 Wiki 词条核心阵营与时间线设定正文。`.repeat(120),
      ].join('\n'),
    );
    const indexLines = Array.from(
      { length: 4 },
      (_, i) =>
        `- [补充检索线索-${i + 1}](https://index.example.test/clue-${i + 1}) [wiki]：INDEX_CLUE_${i + 1} 关于大亚洲战争与世界经济论坛的简短摘要。`,
    );

    const webInput = [
      '### 本项目考据缓存池命中（跨重启复用，零重复联网）',
      ...cacheEntries,
      '### 真联网 Wiki 与权威网页全文深读（已自动沉淀进本项目考据缓存池）',
      ...livePages,
      '### 其余多源检索线索索引',
      ...indexLines,
    ].join('\n\n');

    const budgeted = budgetWebEvidenceText(webInput, SISTER_WEB_EVIDENCE_MAX_BYTES);
    expect(utf8ByteLength(budgeted)).toBeLessThanOrEqual(SISTER_WEB_EVIDENCE_MAX_BYTES);

    // Group 1 must NOT starve Group 2 by eating 87.5% (must stay well below 45% when Group 2 exists)
    const idxCache = budgeted.indexOf('### 本项目考据缓存池命中');
    const idxLive = budgeted.indexOf('### 真联网 Wiki 与权威网页全文深读');
    const idxIndex = budgeted.indexOf('### 其余多源检索线索索引');
    expect(idxCache).toBeGreaterThanOrEqual(0);
    expect(idxLive).toBeGreaterThan(idxCache);
    expect(idxIndex).toBeGreaterThan(idxLive);

    const cacheBytes = utf8ByteLength(budgeted.slice(idxCache, idxLive).trim());
    const liveBytes = utf8ByteLength(budgeted.slice(idxLive, idxIndex).trim());
    expect(cacheBytes).toBeLessThanOrEqual(Math.ceil(SISTER_WEB_EVIDENCE_MAX_BYTES * 0.38));
    expect(liveBytes).toBeGreaterThanOrEqual(Math.floor(SISTER_WEB_EVIDENCE_MAX_BYTES * 0.52));

    // All 6 Group 2 live deep-read articles must enter context via dynamic per-source fair share
    for (let i = 1; i <= 6; i += 1) {
      expect(budgeted).toContain(`LIVE_ARTICLE_MARKER_${i}`);
    }
    // All 4 Group 3 index clues must remain completely visible
    for (let i = 1; i <= 4; i += 1) {
      expect(budgeted).toContain(`INDEX_CLUE_${i}`);
    }
  });

  it('reflows unused budget flexibly when Group 2 is absent and counts exact omitted items when a whole group is skipped', () => {
    const cacheOnlyEntries = Array.from({ length: 5 }, (_, i) =>
      [
        `#### [缓存独享-${i + 1}](https://cache-only.example.test/c-${i + 1})`,
        `CACHE_ONLY_${i + 1}：独立缓存考据详细正文内容。`.repeat(95),
      ].join('\n'),
    );
    const indexLines = Array.from(
      { length: 3 },
      (_, i) => `- [索引-${i + 1}](https://idx-only.example.test/i-${i + 1})：简短线索摘要。`,
    );
    const noLiveInput = [
      '### 本项目考据缓存池命中（跨重启复用，零重复联网）',
      ...cacheOnlyEntries,
      '### 其余多源检索线索索引',
      ...indexLines,
    ].join('\n\n');

    const budgetedNoLive = budgetWebEvidenceText(noLiveInput, SISTER_WEB_EVIDENCE_MAX_BYTES);
    expect(utf8ByteLength(budgetedNoLive)).toBeLessThanOrEqual(SISTER_WEB_EVIDENCE_MAX_BYTES);
    // Without Group 2, Group 1 expands past the 35% cap to utilize remaining budget
    const idxIndex = budgetedNoLive.indexOf('### 其余多源检索线索索引');
    expect(idxIndex).toBeGreaterThan(0);
    const expandedCacheBytes = utf8ByteLength(budgetedNoLive.slice(0, idxIndex).trim());
    expect(expandedCacheBytes).toBeGreaterThan(Math.floor(SISTER_WEB_EVIDENCE_MAX_BYTES * 0.65));

    // Tight budget that forces Group 3 (4 lines) to be skipped completely must report exact item count (>= 4), not 1
    const tightInput = [
      '### 真联网 Wiki 与权威网页全文深读（已自动沉淀进本项目考据缓存池）',
      `#### [主词条](https://tight.example.test/main)\n${'紧凑预算测试正文内容。'.repeat(60)}`,
      '### 其余多源检索线索索引',
      '- [线索A](https://tight.example.test/a)：摘要A',
      '- [线索B](https://tight.example.test/b)：摘要B',
      '- [线索C](https://tight.example.test/c)：摘要C',
      '- [线索D](https://tight.example.test/d)：摘要D',
    ].join('\n\n');
    const tightBudgeted = budgetWebEvidenceText(tightInput, 1_100);
    expect(utf8ByteLength(tightBudgeted)).toBeLessThanOrEqual(1_100);
    const match = /省略余下 (\d+) 个外部考据来源/.exec(tightBudgeted);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(4);
  });
});
