import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { lintChapterReportSchema } from '@closure/shared-contracts/server';
import {
  CLOSURE_FICTION_PACK_IDS,
  computeThreeLayerRanges,
  defaultFictionLintConfig,
  defaultLintConfig,
  extractAssetCardIgnoreTerms,
  getLintEngine,
  loadClosureFictionCatalog,
  loadLintEngine,
  prepareThreeLayerScanContext,
  resetLintEngineForTests,
  resolveActiveFictionRulePacks,
  scanCrossChapterRepetitionRadar,
  selectShuffledSuggestions,
} from '../src/lint/lintEngine';

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '../../../..');

afterEach(() => {
  resetLintEngineForTests();
});

describe('Slice P1 · vendor/llmlint 零侵入契约守卫', () => {
  it('apps/desktop/agent/src/lint/vendor/llmlint 保持逐字节零修改（git diff 与 git status 均为空）', () => {
    const diff = execFileSync('git', ['diff', '--', 'apps/desktop/agent/src/lint/vendor/llmlint'], {
      cwd: REPO_ROOT,
      encoding: 'utf-8',
    });
    const status = execFileSync(
      'git',
      ['status', '--porcelain', '--', 'apps/desktop/agent/src/lint/vendor/llmlint'],
      { cwd: REPO_ROOT, encoding: 'utf-8' },
    );
    expect(diff.trim()).toBe('');
    expect(status.trim()).toBe('');
  });
});

describe('Slice P1 · 三层掩码（叙述 / 口语对白 / 人物内心独白）与零码点偏移', () => {
  it('保护角色口语对白（含内嵌漏闭单引号抗退化、英文直引号、跨行续说）与独立人物心声零误报', async () => {
    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    const prose = [
      // 1. 含内层漏闭单引号 `‘` 的中文双引号对白（旧逐行栈顶相等会在此处整行退化失效）
      '沈砚推开门，冷笑道：“你管这叫‘从某种意义上来说很公平？他不是怯懦，而是清醒！真是笑话！”',
      // 2. 跨行软换行闭合对白
      '林晚抬起头：“值得注意的是，这笔账还没算完，\n瞳孔地震也没用，今天谁也别想赖账。”',
      // 3. 英文直双引号对白
      '角落里有人低声嘟囔："带着一种名为绝望的情绪，沉没成本太高了。"',
      // 4. 独立心声括号 『……』
      '沈砚表面不动声色。『从某种意义上来说，三分薄凉七分讥诮不过是伪装，瞳孔地震才是真的。』',
      // 5. 对白外独立单弯引号心声 ‘……’ 与冒号引导心声 + 括号内心吐槽 + 斜体心声
      '她垂下眼帘，‘值得注意的是，他不是怯懦，而是清醒。’心想：裹挟着这么多算计，大提琴般低沉醇厚的嗓音也盖不住破绽。',
      '（难道这就是三分薄凉七分讥诮？！）*瞳孔地震，这家伙居然早就知道了！*',
    ].join('\n');

    const report = engine!.scanText(prose, { chapterId: 'ep-mask-zero-fp' });
    expect(() => lintChapterReportSchema.parse(report)).not.toThrow();
    expect(report.issues).toEqual([]);

    // 验证三层区间独立分离可观测
    const ctx = prepareThreeLayerScanContext(prose);
    expect(ctx.dialogueRanges.length).toBeGreaterThanOrEqual(3);
    expect(ctx.innerMonologueRanges.length).toBeGreaterThanOrEqual(4);
    expect(ctx.layers.narrative.length).toBe(prose.length);
  });

  it('叙述层八股正常命中，且含 Emoji 代理对 + 同行对白与心声遮罩后 1-based Unicode 码点行列零偏移', async () => {
    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    const line1 =
      '“😂🔥值得注意的是！”『🚀瞳孔地震！』窗外的风裹挟着寒意，他露出三分薄凉七分讥诮。';
    const line2 = '第二段开头『💡真是见鬼』之后，他的瞳孔地震了一下。';
    const text = `${line1}\n${line2}`;

    const report = engine!.scanText(text, { chapterId: 'ep-unicode-offset' });
    expect(() => lintChapterReportSchema.parse(report)).not.toThrow();

    const hitLine2 = report.issues.find((i) => i.line === 2 && i.match === '瞳孔地震');
    expect(hitLine2).toBeDefined();

    const rawLine2Prefix = line2.slice(0, line2.indexOf('瞳孔地震'));
    const expectedCol = Array.from(rawLine2Prefix).length + 1;
    const expectedEndCol = expectedCol + Array.from('瞳孔地震').length - 1;

    expect(hitLine2!.column).toBe(expectedCol);
    expect(hitLine2!.endLine).toBe(2);
    expect(hitLine2!.endColumn).toBe(expectedEndCol);

    // 第一行只有对白和心声外的叙述套话应命中，引号与心声内的词绝不误报
    const line1Matches = report.issues.filter((i) => i.line === 1).map((i) => i.match);
    expect(line1Matches).not.toContain('值得注意的是');
    expect(line1Matches).not.toContain('瞳孔地震');
    expect(line1Matches.some((m) => m.includes('裹挟') || m.includes('三分薄凉'))).toBe(true);
  });

  it('连续段首开引号对白惯例受保护，而单处真实漏闭引号不会吞掉整章后续叙述', () => {
    const text = [
      '“第一段长台词没有闭引号，因为下一段还是同一个人在继续说。',
      '“第二段接着把话说完，在这里正式收尾。”',
      '接下来是正常的叙述层正文。',
      '“这里故意漏写了闭引号，但后边全是旁白叙述。',
      '过了五段之后，窗外寒风呼啸，这里绝不能被吞进对白层。',
      '第六行依然是纯粹的叙述层。',
      '第七行同样是叙述层。',
      '第八行叙述层：瞳孔地震。',
    ].join('\n');

    const ranges = computeThreeLayerRanges(text);
    const lastPhraseStart = text.indexOf('瞳孔地震');
    const swallowed = ranges.protectedRanges.some(
      ([start, end]) => lastPhraseStart >= start && lastPhraseStart < end,
    );
    expect(swallowed).toBe(false);

    const firstParaCheck = text.indexOf('第一段长台词');
    const firstParaProtected = ranges.dialogueRanges.some(
      ([start, end]) => firstParaCheck >= start && firstParaCheck < end,
    );
    expect(firstParaProtected).toBe(true);
  });
});

describe('Slice P1 · asset_cards 专名/别名/马甲名自动豁免与默认关闭 vocabulary.r18', () => {
  it('自动将角色真名、identity/basics 别名、shortName、地标及 masqueradeIdentities 注入 ignoreTerms', async () => {
    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    const assetCards = [
      {
        id: 'char-1',
        type: 'character',
        name: '瞳孔地震尊者',
        identity: { aliases: ['清冽的雪松气息'] },
        basics: { aliases: ['三分薄凉七分讥诮'] },
        masqueradeIdentities: [
          {
            personaId: 'persona-cello',
            codename: '大提琴般低沉醇厚的嗓音',
            layer: 'mid_alias',
            status: 'tightly_hidden',
          },
          { name: '耳根红得快要滴血' },
          '裹挟着黑雾之人',
        ],
      },
      {
        id: 'org-1',
        type: 'organization',
        name: '天枢阁',
        basics: { shortName: '命运的齿轮盟' },
      },
      {
        id: 'loc-1',
        type: 'location',
        name: '北境荒原',
        landmarks: ['喉结上下滚动了一下崖'],
      },
    ];

    const extracted = extractAssetCardIgnoreTerms(assetCards, ['特许招式名']);
    expect(extracted).toContain('瞳孔地震尊者');
    expect(extracted).toContain('清冽的雪松气息');
    expect(extracted).toContain('大提琴般低沉醇厚的嗓音');
    expect(extracted).toContain('耳根红得快要滴血');
    expect(extracted).toContain('裹挟着黑雾之人');
    expect(extracted).toContain('命运的齿轮盟');
    expect(extracted).toContain('喉结上下滚动了一下崖');
    expect(extracted).toContain('特许招式名');

    const text =
      '瞳孔地震尊者带着清冽的雪松气息走过喉结上下滚动了一下崖，化名大提琴般低沉醇厚的嗓音的刺客穿过命运的齿轮盟，裹挟着黑雾之人现身；然而旁边的护卫后槽牙都快咬碎了。';
    const report = engine!.scanText(text, {
      chapterId: 'ep-ignore-assets',
      assetCards,
    });

    const matchedTexts = report.issues.map((i) => i.match);
    expect(matchedTexts).not.toContain('瞳孔地震');
    expect(matchedTexts).not.toContain('清冽的雪松气息');
    expect(matchedTexts).not.toContain('大提琴般低沉醇厚的嗓音');
    expect(matchedTexts).not.toContain('喉结上下滚动了一下');
    expect(matchedTexts).not.toContain('裹挟');
    // 未在专名白名单中的真实套话照常检出
    expect(matchedTexts).toContain('后槽牙都快咬碎了');
  });

  it('默认强制关闭上游无门控 vocabulary.r18（不触发粗俗替换词污染）', async () => {
    expect(defaultFictionLintConfig().namespaces['vocabulary.r18']).toEqual({
      enabled: false,
    });

    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    // 以下词汇均来自 vendor/llmlint/rulesets/builtin/default/rules/vocabulary/r18.json
    const sampleText = '药浴过后，温热的水流漫过胸膛、乳房与修长的双腿，甬道深处传来回响。';
    const report = engine!.scanText(sampleText, {
      chapterId: 'ep-no-upstream-r18',
      bookDistributionProfile: 'adult_native_r18',
    });

    const upstreamR18Hits = report.issues.filter((i) => i.namespace === 'vocabulary.r18');
    expect(upstreamR18Hits).toEqual([]);
  });
});

describe('Slice P1 · 按书籍与单章尺度动态挂载 rulesets/closure-fiction/ 实表联调', () => {
  it('仓库 rulesets/closure-fiction/ 四套真实 JSON 词表 100% 从磁盘加载且零诊断异常', async () => {
    const catalog = await loadClosureFictionCatalog();
    expect(catalog.rootDir).not.toBeNull();
    expect(catalog.diagnostics).toEqual([]);

    for (const packId of CLOSURE_FICTION_PACK_IDS) {
      const pack = catalog.packs[packId];
      expect(pack, `词包 ${packId} 必须存在`).toBeDefined();
      expect(pack.fromDisk, `词包 ${packId} 必须从磁盘实表加载`).toBe(true);
      expect(pack.rules.length + pack.cooccurrenceRules.length).toBeGreaterThan(0);
    }
  });

  it('公开连载章与双轨公开主线章挂载 platform-audit-redline；纯 R18 整书与 12.5 解限章关闭红线并改挂 adult-anti-greasy-slop', async () => {
    expect(resolveActiveFictionRulePacks({ bookDistributionProfile: 'public_serialized' })).toEqual(
      ['ai-cliche-vocabulary', 'webnovel-12-slop-families', 'platform-audit-redline'],
    );
    expect(
      resolveActiveFictionRulePacks({
        bookDistributionProfile: 'dual_track_hybrid',
        distributionMode: 'public_platform',
      }),
    ).toEqual(['ai-cliche-vocabulary', 'webnovel-12-slop-families', 'platform-audit-redline']);
    expect(
      resolveActiveFictionRulePacks({
        bookDistributionProfile: 'dual_track_hybrid',
        distributionMode: 'internal_unlocked',
      }),
    ).toEqual(['ai-cliche-vocabulary', 'webnovel-12-slop-families', 'adult-anti-greasy-slop']);
    expect(resolveActiveFictionRulePacks({ bookDistributionProfile: 'adult_native_r18' })).toEqual([
      'ai-cliche-vocabulary',
      'webnovel-12-slop-families',
      'adult-anti-greasy-slop',
    ]);

    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    // A. 正常直白/文学成人感官描写（无油腻霸总词、无廉价羞耻雅称、无医学化验单腔）
    const candidAdultScene =
      '夜色里她一丝不挂地靠在床沿，滚烫的呼吸擦过锁骨与乳房，阴茎抵住温热的小腹，他掌心在大腿内侧轻轻摩挲，急促的喘息在帐中起伏。';

    // 1) 在公开连载章（public_platform）中，平台机审红线必须准确预警拦截
    const publicReport = engine!.scanText(candidAdultScene, {
      chapterId: 'ep-12-public',
      bookDistributionProfile: 'dual_track_hybrid',
      distributionMode: 'public_platform',
    });
    expect(() => lintChapterReportSchema.parse(publicReport)).not.toThrow();
    expect(
      publicReport.issues.some(
        (i) =>
          i.namespace === 'audit.platform-redline' || i.ruleId.startsWith('closure.audit-redline'),
      ),
    ).toBe(true);

    // 2) 在纯 R18 整书（adult_native_r18）与 12.5 番外解限章（internal_unlocked）中，平台红线关闭，正常成人身体/感官词 100% 零误伤！
    for (const unlockedOpts of [
      { chapterId: 'ep-r18-book', bookDistributionProfile: 'adult_native_r18' as const },
      {
        chapterId: 'ep-12.5-bonus',
        bookDistributionProfile: 'dual_track_hybrid' as const,
        distributionMode: 'internal_unlocked' as const,
      },
    ]) {
      const unlockedReport = engine!.scanText(candidAdultScene, unlockedOpts);
      expect(() => lintChapterReportSchema.parse(unlockedReport)).not.toThrow();
      expect(unlockedReport.issues).toEqual([]);
    }

    // B. 油腻劣质套话（含对白内的油腻台词）与羞耻器官雅称在纯 R18 与 12.5 解限章中被 adult-anti-greasy-slop 精准狙击
    const greasyR18Scene = [
      '他冷笑一声：“女人，你在玩火。”',
      '下一秒他理智之弦崩断，胯下昂扬的巨龙抵住湿润的蜜洞与桃源，海绵体充血膨胀，她瞬间化作一滩春水。',
    ].join('\n');
    const greasyReport = engine!.scanText(greasyR18Scene, {
      chapterId: 'ep-r18-greasy',
      bookDistributionProfile: 'adult_native_r18',
    });
    expect(() => lintChapterReportSchema.parse(greasyReport)).not.toThrow();
    expect(greasyReport.issues.length).toBeGreaterThanOrEqual(4);
    expect(greasyReport.issues.some((i) => i.match.includes('女人，你在玩火'))).toBe(true);
    expect(greasyReport.issues.some((i) => i.match.includes('巨龙'))).toBe(true);
    expect(
      greasyReport.issues.some((i) => i.match.includes('蜜洞') || i.match.includes('桃源')),
    ).toBe(true);
    expect(greasyReport.issues.some((i) => i.match.includes('海绵体充血'))).toBe(true);
  });

  it('通用磁盘规则加载器同时兼容自定义目录 JSON 规则包（含 suggestions 词袋与共现规则）', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'closure-fiction-rules-'));
    try {
      writeFileSync(
        join(tempDir, 'ai-cliche-vocabulary.json'),
        JSON.stringify([
          {
            id: 'custom.ai.test-word',
            namespace: 'cliche.ai-vocabulary',
            title: '测试AI套壳词',
            level: 'medium',
            targets: ['宛如命运的馈赠'],
            suggestions: ['恰逢其会', '偏巧赶上', '正撞进怀里'],
          },
        ]),
        'utf-8',
      );
      writeFileSync(
        join(tempDir, 'adult-anti-greasy-slop.json'),
        JSON.stringify({
          rules: [
            {
              id: 'custom.adult.greasy-test',
              title: '测试油腻雅称',
              level: 'high',
              terms: ['邪魅狂狷的巨龙'],
              suggestions: ['沉重滚烫的呼吸', '紧绷的身体线条'],
            },
          ],
        }),
        'utf-8',
      );

      const customEngine = await loadLintEngine(defaultLintConfig(), {
        closureFictionRulesetsDir: tempDir,
      });
      expect(customEngine).not.toBeNull();

      const r18Hit = customEngine!.scanText('夜色下宛如命运的馈赠，他亮出邪魅狂狷的巨龙。', {
        chapterId: 'ep-custom-disk',
        bookDistributionProfile: 'adult_native_r18',
      });
      const hitIds = r18Hit.issues.map((i) => i.ruleId);
      expect(hitIds).toContain('custom.ai.test-word');
      expect(hitIds).toContain('custom.adult.greasy-test');
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Slice P1 · 确定性无放回洗牌词袋 selectShuffledSuggestions', () => {
  const candidates = ['目光微沉', '垂下眼帘', '视线落在杯沿', '神色未动', '淡淡瞥了一眼'];

  it('相同输入 100% 确定性幂等，且同章连续 N 次命中的首选推荐词严格无放回互不重复', () => {
    const firstCall = selectShuffledSuggestions('rule.eyes', 0, 'chapter-07', candidates);
    const secondCall = selectShuffledSuggestions('rule.eyes', 0, 'chapter-07', candidates);
    expect(secondCall).toEqual(firstCall);
    expect(firstCall).toHaveLength(candidates.length);

    // 第 1 轮牌靴（occurrenceIndex = 0..4）的首词必须覆盖全部 5 个候选，零重复
    const firstDeckLeads = Array.from(
      { length: candidates.length },
      (_, idx) => selectShuffledSuggestions('rule.eyes', idx, 'chapter-07', candidates)[0]!,
    );
    expect(new Set(firstDeckLeads).size).toBe(candidates.length);

    // 第 2 轮牌靴（occurrenceIndex = 5..9）重新洗牌后，首词依然严格无放回覆盖全部 5 个候选
    const secondDeckLeads = Array.from(
      { length: candidates.length },
      (_, idx) =>
        selectShuffledSuggestions(
          'rule.eyes',
          candidates.length + idx,
          'chapter-07',
          candidates,
        )[0]!,
    );
    expect(new Set(secondDeckLeads).size).toBe(candidates.length);

    // 不同章节种子（chapter-01..chapter-12）的首处命中不会永远锁死在同一个首词
    const crossChapterLeads = new Set(
      Array.from(
        { length: 12 },
        (_, idx) => selectShuffledSuggestions('rule.eyes', 0, `chapter-${idx + 1}`, candidates)[0]!,
      ),
    );
    expect(crossChapterLeads.size).toBeGreaterThan(1);
  });

  it('端到端集成：scanText 同章连续命中同一八股规则时，每处 fix.replacements[0] 自动轮换不撞词', async () => {
    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    const repeatedSlop = [
      '第一处：听到密报，他瞬间瞳孔地震。',
      '第二处：翻到下一页时，他又一次瞳孔地震。',
      '第三处：看清落款印鉴，门外的副官也瞳孔地震。',
      '第四处：直到烛火熄灭，众人依旧瞳孔地震。',
    ].join('\n');

    const report = engine!.scanText(repeatedSlop, {
      chapterId: 'ep-shuffle-e2e',
      chapterSeed: 'ep-shuffle-e2e',
    });
    const pupilIssues = report.issues.filter(
      (i) => i.ruleId === 'closure.slop12.f03.pupil-earthquake',
    );
    expect(pupilIssues).toHaveLength(4);

    const leads = pupilIssues.map((i) => i.fix!.replacements[0]!);
    expect(new Set(leads).size).toBe(4);
  });
});

describe('Slice P1 · 本地跨章高频复读词雷达 scanCrossChapterRepetitionRadar', () => {
  it('精准检出单章突刺词与跨章黏着口头禅，排除停用词、对白/心声口癖与 asset_cards 专名（防人名碎片误报）', () => {
    const assetCards = [
      {
        id: 'c-1',
        type: 'character',
        name: '沈寒川',
        basics: { aliases: ['玄冥尊主'] },
        masqueradeIdentities: [{ name: '夜鸦先生' }],
      },
      {
        id: 'c-2',
        type: 'character',
        name: '苏晚星',
      },
    ];

    const recentChapters = [
      {
        chapterId: 'ch-03',
        text: '沈寒川走进长街，不由自主地停下脚步，喉结滚动了一下。苏晚星站在檐下，不由自主地攥紧油纸伞。',
      },
      {
        chapterId: 'ch-02',
        text: '夜鸦先生翻开卷宗，喉结滚动，手指不由自主地敲击桌面。“荒谬绝伦！荒谬绝伦！”他连骂两声。',
      },
      {
        chapterId: 'ch-01',
        text: '玄冥尊主站在高台，不由自主地望向北境，喉结滚动着咽下冷气。『荒谬绝伦，实在荒谬绝伦！』',
      },
    ];

    const currentChapter = {
      chapterId: 'ch-04',
      text: [
        '沈寒川推开木门，微不可察地皱起眉。因为外头风雪很大，所以他们已经等了很久。',
        '苏晚星递过茶盏，指尖微不可察地顿了顿。“荒谬绝伦，真是荒谬绝伦！”沈寒川低声道。',
        '『荒谬绝伦！这群人简直荒谬绝伦！』沈寒川心里冷笑，面上却只是微不可察地点头。',
        '烛火摇曳，沈寒川不由自主地按住剑柄，喉结滚动，目光微不可察地扫过窗棂，又微不可察地收回视线。',
      ].join('\n'),
    };

    const radar = scanCrossChapterRepetitionRadar({
      currentChapter,
      recentChapters,
      assetCards,
    });

    const terms = radar.items.map((item) => item.term);
    const spikeTerms = radar.spikeWords.map((item) => item.term);
    const stickyTerms = radar.stickyWords.map((item) => item.term);

    // 1. 当前章密集出现 5 次的四字成语「微不可察」完整组装进入单章突刺词，且 1-based 行列锚点准确
    expect(spikeTerms).toContain('微不可察');
    const spikeEntry = radar.spikeWords.find((w) => w.term === '微不可察')!;
    expect(spikeEntry.currentCount).toBe(5);
    expect(spikeEntry.currentChapterSpans.length).toBe(5);
    expect(spikeEntry.currentChapterSpans[0]!.line).toBe(1);

    // 2. 连续 4 章出现的「不由自主」与双词搭配「喉结滚动」进入跨章口头禅
    expect(stickyTerms).toContain('不由自主');
    expect(stickyTerms).toContain('喉结滚动');
    const stickyEntry = radar.stickyWords.find((w) => w.term === '不由自主')!;
    expect(stickyEntry.chapterSpread).toBe(4);

    // 3. 角色名「沈寒川」「苏晚星」「夜鸦先生」及其分词碎片「寒川」「晚星」一律零误报
    expect(terms).not.toContain('沈寒川');
    expect(terms).not.toContain('寒川');
    expect(terms).not.toContain('苏晚星');
    expect(terms).not.toContain('晚星');
    expect(terms).not.toContain('夜鸦先生');

    // 4. 仅出现在口语对白与内心独白中的角色口癖「荒谬绝伦」一律零误报
    expect(terms).not.toContain('荒谬绝伦');

    // 5. 语法停用词零误报
    expect(terms).not.toContain('因为');
    expect(terms).not.toContain('所以');
    expect(terms).not.toContain('他们');
    expect(terms).not.toContain('已经');
  });

  it('性能基准门禁：3,500 字 × 4 章（≥14,000 字）跨章复读词扫描耗时严格 < 30ms', () => {
    const diverseScenePool = [
      '檐角的铜铃在晚风里轻轻晃动，灰白石阶上凝着一层薄霜，打更的老人裹紧棉袄走过牌坊。',
      '东厢房的桐油灯芯偶尔跳动两下，摊开的兵部塘报边角微卷，案头青瓷碗里的茶汤早已凉透。',
      '城南渡口停着三艘乌篷货船，艄公弯腰解开麻绳缆桩，浑浊河水拍打着斑驳的木质栈桥。',
      '铁匠铺里炉火正旺，赤膊学徒抡起大锤砸向烧红的铁坯，火星四溅落在潮湿的泥地上。',
      '藏书阁二楼静悄悄的，唯有翻动竹简与宣纸的细碎声响，斜阳穿过雕花木窗照亮浮尘。',
      '马厩里的枣红马打了个响鼻，马夫抱来一捆新割的干草添进槽里，转身拍去衣襟上的草屑。',
      '药铺掌柜拨弄着紫檀算盘，学徒踩着木梯拉开一格格百子柜，空气里飘着甘草与陈皮的微苦。',
      '北城门外车马排成长龙，守城校尉逐一核验路引文牒，长枪兵立在拒马桩后神色肃然。',
      '集市角落的面摊支着蓝布篷，沸水锅里翻滚着细白阳春面，葱花与猪油香气顺风飘出半条街。',
      '演武场上积雪被扫到两侧，十几名年轻弟子握着木枪演练步法，呼出的白气转瞬消散。',
      '巡捕房的值班差役打着哈欠合上名册，墙角铜壶里的热水咕嘟作响，窗纸被朔风吹得微微发紧。',
      '酒肆二楼靠窗坐着两名行脚商，桌上摆着一碟茴香豆与半壶温黄酒，低声议论着关外皮货行情。',
      '后院古井边的辘轳吱呀转动，厨娘提着满桶井水走回灶间，顺手掩上了半开的柴扉。',
      '山道蜿蜒深入密林，枯黄松针铺满石径，惊起的灰雀扑棱棱掠过光秃秃的树梢。',
      '“先别声张，等暗桩把粮草押运路线摸清再动手。”陆执搁下狼毫笔，吹干信纸上的墨迹。',
      '『这账册第三页的银两数目分明对不上，定是有人暗中做过手脚。』她合上账本放回暗格。',
    ];

    function buildRealisticChapter(chapterOffset: number): string {
      const parts: string[] = [];
      let len = 0;
      let step = 0;
      while (len < 3600) {
        const base = diverseScenePool[(chapterOffset * 5 + step) % diverseScenePool.length]!;
        // 每隔 5 句自然植入一次作者跨章惯性口头禅「不由自主」与「微不可察」
        const injected =
          step % 5 === 0 ? `陆执不由自主地望向窗外，微不可察地蹙起眉。${base}` : base;
        parts.push(injected);
        len += injected.length;
        if (step % 4 === 3) {
          parts.push('\n');
          len += 1;
        }
        step += 1;
      }
      return parts.join('');
    }

    const currentChapter = { chapterId: 'bench-04', text: buildRealisticChapter(0) };
    const recentChapters = [
      { chapterId: 'bench-03', text: buildRealisticChapter(1) },
      { chapterId: 'bench-02', text: buildRealisticChapter(2) },
      { chapterId: 'bench-01', text: buildRealisticChapter(3) },
    ];

    expect(currentChapter.text.length).toBeGreaterThanOrEqual(3500);
    expect(recentChapters.every((c) => c.text.length >= 3500)).toBe(true);

    // 预热两次消除首次 ICU 分词器初始化与 V8 TurboFan JIT 抖动，随后取 5 次连续实测中位数以抗多进程调度抢占毛刺
    for (let w = 0; w < 2; w++) {
      scanCrossChapterRepetitionRadar({
        currentChapter,
        recentChapters,
        assetCards: [{ id: 'char-lu', type: 'character', name: '陆执' }],
      });
    }

    const runs: Array<{
      report: ReturnType<typeof scanCrossChapterRepetitionRadar>;
      wallMs: number;
    }> = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      const r = scanCrossChapterRepetitionRadar({
        currentChapter,
        recentChapters,
        assetCards: [{ id: 'char-lu', type: 'character', name: '陆执' }],
      });
      runs.push({ report: r, wallMs: performance.now() - t0 });
    }
    runs.sort((a, b) => a.wallMs - b.wallMs);
    const { report, wallMs } = runs[2]!;

    // 本地严格守住 < 30ms；CI（如 2-core GitHub Actions Windows 并行跑 4 worker）预留 OS 调度抢占余量
    const maxBudgetMs = process.env.CI ? 100 : 30;
    expect(report.scannedChars).toBeGreaterThanOrEqual(14000);
    expect(report.elapsedMs).toBeLessThan(maxBudgetMs);
    expect(wallMs).toBeLessThan(maxBudgetMs);
    console.info(
      `[radar-benchmark] scannedChars=${report.scannedChars} elapsedMs=${report.elapsedMs} wallMs=${wallMs.toFixed(2)} budgetMs=${maxBudgetMs}`,
    );

    const stickyTerms = report.stickyWords.map((w) => w.term);
    expect(stickyTerms).toContain('不由自主');
    expect(stickyTerms).toContain('微不可察');
    expect(stickyTerms).not.toContain('陆执');
  });
});
