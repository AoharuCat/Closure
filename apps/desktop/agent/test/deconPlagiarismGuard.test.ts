import { describe, expect, it } from 'vitest';
import {
  buildCharShingles,
  collectProjectEntityTerms,
  detectVerbatimPassageCopies,
  evaluateFiveGramSimilarity,
  extractDeconStyleExcerptsFromMarkdown,
  normalizeForFiveGramScan,
  runDeconPlagiarismGuard,
  scanDeconProperNounLeaks,
} from '../src/lint/proseDriftAndVoiceLedger';
import {
  hasNarrativeFeatureBlock,
  isLintSourceMechanicallyConfirmed,
} from '../src/nodes/chapter-nodes';
import {
  createLintNode,
  LINT_PROSE_DIAGNOSTICS_KEY,
  type LintProseDiagnosticsArtifact,
} from '../src/nodes/lint-node';
import type { RunSnapshot } from '../src/contracts/run';

function makeRun(projectPath: string, artifacts: Record<string, unknown>): RunSnapshot {
  return {
    runId: 'run-decon-guard-test',
    status: 'running',
    currentNodeId: null,
    projectPath,
    completedNodes: [],
    pendingNodes: [],
    artifacts,
    review: null,
    archive: null,
    delivery: null,
    feedback: null,
  };
}

function makeMockEngine(visibleChars = 200) {
  return {
    scanText: () => ({
      chapterId: 'ch-decon',
      issues: [],
      densityIssues: [],
      summary: { total: 0, high: 0, medium: 0, low: 0, visibleChars },
      upstream: { repo: 'test', commit: '000', ruleVersion: '1.0' },
    }),
    filterByReview: <T>(r: T) => r,
  };
}

describe('deconPlagiarismGuard pure helpers', () => {
  it('normalizes punctuation/whitespace and builds bounded 5-gram shingles', () => {
    const norm = normalizeForFiveGramScan('暴雨，倾盆！林舟推开“木门” —— 123。');
    expect(norm).toBe('暴雨倾盆林舟推开木门123');
    expect(buildCharShingles('短文本', 5).size).toBe(0);
    expect(buildCharShingles('一二三四五六七', 5)).toEqual(
      new Set(['一二三四五', '二三四五六', '三四五六七']),
    );
    expect(buildCharShingles('一二三四五六七八九十', 5, 2).size).toBe(2);
  });

  it('detects leaked source proper nouns with offsets/paragraphs and excludes projectAllowedTerms', () => {
    const draft =
      '第一段：萧炎走入青云门。\n\n第三行：萧炎再次望向云岚宗。Online line has no lint.';
    const hits = scanDeconProperNounLeaks(
      draft,
      ['萧炎', '云岚宗', '青云门', 'lin', '他'],
      ['青云门'],
    );
    expect(hits.map((h) => h.term)).toEqual(['萧炎', '云岚宗']);
    expect(hits[0]?.count).toBe(2);
    expect(hits[0]?.paragraphIds).toEqual(['P1', 'P2']);
    expect(hits[0]?.sampleOffsets).toHaveLength(2);
    expect(hits[1]?.paragraphIds).toEqual(['P2']);
  });

  it('flags high 5-gram overlap via Jaccard or Containment without blocking', () => {
    const excerpt = '雨夜茶馆的青石板泛着冷光，他攥紧袖口那枚沾血的黄铜钥匙没有开口说话。';
    const copiedDraft =
      '开场铺垫了一段完全不同的市井场景。雨夜茶馆的青石板泛着冷光，他攥紧袖口那枚沾血的黄铜钥匙没有开口说话。收尾换到另一条长街。';
    const originalDraft = '清晨港口弥漫海雾，沈清站在铁栈桥边核对货单，远处汽笛长鸣惊起一阵白鸥。';

    const copied = evaluateFiveGramSimilarity(copiedDraft, [
      { label: 'style:excerpt', text: excerpt },
    ]);
    expect(copied[0]?.flagged).toBe(true);
    expect(copied[0]?.containment).toBeGreaterThan(0.9);
    expect(copied[0]?.sharedShingleCount).toBeGreaterThanOrEqual(6);

    const clean = evaluateFiveGramSimilarity(originalDraft, [
      { label: 'style:excerpt', text: excerpt },
    ]);
    expect(clean[0]?.flagged).toBe(false);
    expect(clean[0]?.sharedShingleCount).toBe(0);
  });

  it('extracts fenced excerpt/appendix blocks from style markdown while ignoring headings inside fences', () => {
    const md = [
      '# 风格卡片',
      '## ① 声音画像',
      '冷峻克制。',
      '## ⑬ 节选（few-shot）',
      '```text',
      '## 第九章 并非新节',
      '雨夜灯影晃动，林舟指尖轻叩桌面。',
      '```',
      '## ⑭ 原文附录',
      '```text',
      '附录参考段落：铜壶滚水翻涌，茶香漫过木窗。',
      '```',
    ].join('\n');
    const extracted = extractDeconStyleExcerptsFromMarkdown(md);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]?.label).toBe('style:excerpt');
    expect(extracted[0]?.text).toContain('## 第九章 并非新节');
    expect(extracted[1]?.label).toBe('style:appendix');
    expect(extracted[1]?.text).toContain('铜壶滚水翻涌');
  });

  it('returns nonBlocking: true report with advisory messages', () => {
    const report = runDeconPlagiarismGuard({
      draftText: '萧炎低头看着桌面，雨夜茶馆的青石板泛着冷光，他攥紧袖口那枚沾血的黄铜钥匙。',
      sourceProperNouns: ['萧炎'],
      sourceExcerpts: [
        { label: 'ref1', text: '雨夜茶馆的青石板泛着冷光，他攥紧袖口那枚沾血的黄铜钥匙。' },
      ],
    });
    expect(report.nonBlocking).toBe(true);
    expect(report.hasWarnings).toBe(true);
    expect(report.advisoryMessages.length).toBeGreaterThanOrEqual(2);
  });
});

describe('lint-node deconOriginGuard integration', () => {
  it('emits non-blocking low advisories, filters adult_only blocks on public track, and respects project ignoreTerms', async () => {
    const lintNode = createLintNode({ getEngine: async () => makeMockEngine() as never });
    const draft =
      '林舟站在青云门前，看见萧炎沿着石阶走近。雨夜茶馆青石板泛着冷光，指节抵住黄铜钥匙。';
    const run = makeRun('', {
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-decon' },
      'draft.initial': { chapterId: 'ch-decon', text: draft },
      asset_cards: [{ id: 'c1', type: 'location', name: '青云门' }],
      decon_source_proper_nouns: ['萧炎', '青云门'],
      decon_source_excerpts: [
        '<!-- adult_only_start -->\n雨夜茶馆青石板泛着冷光，指节抵住黄铜钥匙。\n<!-- adult_only_end -->',
      ],
    });

    const result = await lintNode.run({ run, requirement: '' });
    const diag = run.artifacts[LINT_PROSE_DIAGNOSTICS_KEY] as LintProseDiagnosticsArtifact;
    expect(diag.deconOriginGuard?.nonBlocking).toBe(true);
    expect(diag.deconOriginGuard?.properNounLeaks.map((l) => l.term)).toEqual(['萧炎']);
    expect(diag.deconOriginGuard?.fiveGramOverlaps).toEqual([]);

    const report = result.artifact as {
      issues: Array<{ ruleId: string; level: string; review: string }>;
    };
    const deconIssues = report.issues.filter((i) => i.ruleId.startsWith('closure-decon.'));
    expect(deconIssues).toHaveLength(1);
    expect(deconIssues[0]?.ruleId).toBe('closure-decon.proper-noun-leak');
    expect(deconIssues[0]?.level).toBe('high');
    expect(deconIssues[0]?.review).toBe('agent');
  });

  it('extracts project entity terms & excludes generic stopwords, detects >=18-char verbatim copies, and confirms auto_revise routing', async () => {
    const terms = collectProjectEntityTerms(
      [
        {
          id: 'c1',
          type: 'character',
          name: '沈砚',
          aliases: ['阿砚', '修表匠'],
          addressForms: { 师妹: '砚师兄' },
          basics: { faction: '天工坊' },
          abilities: { techniques: ['盲拆机括'] },
        },
      ],
      { title: '机括残夜', locations: ['黑水巷'] },
    );
    expect(terms).toEqual(
      expect.arrayContaining(['沈砚', '阿砚', '修表匠', '砚师兄', '天工坊', '盲拆机括', '黑水巷']),
    );

    const genericHits = scanDeconProperNounLeaks('先生与师父站在长老身后。', [
      '先生',
      '师父',
      '长老',
      '萧炎',
    ]);
    expect(genericHits).toEqual([]);

    const sourceExcerpt =
      '暴雨顺着青瓦檐角倾泻下来，他攥紧袖口里那枚冰凉的黄铜钥匙，连呼吸都压得极轻。';
    const draft = `第一段：沈砚在天工坊见到了萧炎。\n\n第二段：暴雨顺着青瓦檐角倾泻下来，他攥紧袖口里那枚冰凉的黄铜钥匙，转身推开铁门。`;
    const copies = detectVerbatimPassageCopies(draft, [
      { label: 'exemplar:ex-1', text: sourceExcerpt },
    ]);
    expect(copies).toHaveLength(1);
    expect(copies[0]?.paragraphId).toBe('P2');
    expect(copies[0]?.charCount).toBeGreaterThanOrEqual(18);

    // <18 consecutive chars must NOT trigger verbatim-copy
    const shortCopies = detectVerbatimPassageCopies('暴雨顺着青瓦檐角倾泻下来，他转身离开。', [
      { label: 'exemplar:ex-1', text: sourceExcerpt },
    ]);
    expect(shortCopies).toEqual([]);

    const lintNode = createLintNode({ getEngine: async () => makeMockEngine() as never });
    const run = makeRun('', {
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-auto-revise' },
      'draft.initial': { chapterId: 'ch-auto-revise', text: draft },
      asset_cards: [{ id: 'c1', type: 'character', name: '沈砚', basics: { faction: '天工坊' } }],
      decon_source_proper_nouns: ['萧炎', '天工坊', '先生'],
      decon_source_excerpts: [{ label: 'exemplar:ex-1', text: sourceExcerpt }],
    });
    const lintRes = await lintNode.run({ run, requirement: '' });
    const lintArtifact = lintRes.artifact as {
      issues: Array<{ ruleId: string; level: string; review: string; match: string }>;
    };
    const leakIssue = lintArtifact.issues.find(
      (i) => i.ruleId === 'closure-decon.proper-noun-leak',
    );
    const copyIssue = lintArtifact.issues.find((i) => i.ruleId === 'closure-decon.verbatim-copy');
    expect(leakIssue?.level).toBe('high');
    expect(leakIssue?.review).toBe('agent');
    expect(copyIssue?.level).toBe('high');
    expect(copyIssue?.review).toBe('agent');

    // Mechanically confirmed source='lint' findings must bypass escalate_user (allowing auto_revise)
    expect(
      isLintSourceMechanicallyConfirmed(
        { subClass: 'closure-decon.proper-noun-leak', quote: '萧炎' },
        lintArtifact,
      ),
    ).toBe(true);
    expect(
      isLintSourceMechanicallyConfirmed(
        { subClass: 'closure-decon.verbatim-copy', quote: copyIssue!.match },
        lintArtifact,
      ),
    ).toBe(true);
    expect(
      hasNarrativeFeatureBlock(
        {
          dimensions: [
            {
              name: '文风与叙事特征',
              findings: [
                {
                  severity: 'block',
                  source: 'lint',
                  subClass: 'closure-decon.proper-noun-leak',
                  quote: '萧炎',
                },
                {
                  severity: 'block',
                  source: 'lint',
                  subClass: 'closure-decon.verbatim-copy',
                  quote: copyIssue!.match,
                },
              ],
            },
          ],
        },
        lintArtifact,
      ),
    ).toBe(false);
  });

  it('skips object-shaped adult_only/author_only excerpts on public track and sanitizes labels', async () => {
    const lintNode = createLintNode({ getEngine: async () => makeMockEngine() as never });
    const adultSnippet = '烛影摇曳的私密暖阁内丝绸散落肩头气息交错难分。';
    const authorSnippet = '作者私密大纲草稿绝不可在公开发行轨道暴露的秘密伏笔。';
    const publicSnippet = '雨夜茶馆的青石板泛着冷光，他攥紧袖口那枚沾血的黄铜钥匙。';
    const draft = `${adultSnippet}\n${authorSnippet}\n${publicSnippet}`;

    const run = makeRun('', {
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-decon-meta' },
      'draft.initial': { chapterId: 'ch-decon-meta', text: draft },
      decon_source_excerpts: [
        { label: 'adult-snake', rating_scope: 'adult_only', text: adultSnippet },
        { label: 'adult-camel', ratingScope: 'adult_only', text: adultSnippet },
        { label: 'adult-flag-snake', adult_only: true, text: adultSnippet },
        { label: 'adult-flag-camel', adultOnly: true, text: adultSnippet },
        { label: 'adult-r18', r18: true, text: adultSnippet },
        { label: 'adult-dist-snake', distribution_mode: 'internal_unlocked', text: adultSnippet },
        { label: 'adult-dist-camel', distributionMode: 'internal_unlocked', text: adultSnippet },
        { label: 'author-snake', author_only: true, text: authorSnippet },
        { label: 'author-camel', authorOnly: true, text: authorSnippet },
        { label: 'author-vis', visibility: 'author_only', text: authorSnippet },
        {
          label: '<!-- adult_only_start -->SECRET_LABEL_LEAK<!-- adult_only_end -->',
          text: publicSnippet,
        },
      ],
    });

    const result = await lintNode.run({ run, requirement: '' });
    const diag = run.artifacts[LINT_PROSE_DIAGNOSTICS_KEY] as LintProseDiagnosticsArtifact;
    const overlaps = diag.deconOriginGuard?.fiveGramOverlaps ?? [];
    expect(overlaps).toHaveLength(1);
    expect(overlaps[0]?.sourceLabel).toBe('decon:excerpt#11');
    expect(overlaps[0]?.flagged).toBe(true);

    const serialized = JSON.stringify({ diag: diag.deconOriginGuard, artifact: result.artifact });
    expect(serialized).not.toContain('私密暖阁');
    expect(serialized).not.toContain('作者私密大纲');
    expect(serialized).not.toContain('SECRET_LABEL_LEAK');
  });

  it('skips deconOriginGuard inside 00000 showcase sandbox', async () => {
    const lintNode = createLintNode({ getEngine: async () => makeMockEngine() as never });
    const run = makeRun('C:/tmp/showcase-sandbox/00000-demo', {
      chapter_brief_input: { episodeId: 'ep-1', chapterId: 'ch-0' },
      'draft.initial': { chapterId: 'ch-0', text: '萧炎出现。' },
      decon_source_proper_nouns: ['萧炎'],
    });
    const result = await lintNode.run({ run, requirement: '' });
    const diag = run.artifacts[LINT_PROSE_DIAGNOSTICS_KEY] as LintProseDiagnosticsArtifact;
    expect(diag.deconOriginGuard).toBeUndefined();
    expect((result.artifact as { issues: unknown[] }).issues).toHaveLength(0);
  });
});
