import { describe, expect, it } from 'vitest';
import {
  applyMinimalWindowResolution,
  computeBoundedCharDiffHunks,
  mergeTextCharLevelThreeWay,
  preserveAuthorEditsOnRederive,
} from '../index.js';

const DEFAULT_MINIMAL_CONFLICT_WINDOW_CHARS = 512;

describe('charThreeWayMerge (native Rust)', () => {
  it('auto-merges disjoint head and tail edits inside a 600+ char single-line Chinese paragraph with 0 conflicts', () => {
    const headBase = '第一句：北境星门在寒冬子夜缓缓开启，守门长老点燃了青铜古灯。';
    const middle =
      '中段纪事：千年前星辉帝国以九座观测塔镇压裂隙，每逢朔月便须由三脉弟子轮值校正星轨坐标，防止域外虚空潮汐倒灌入主世界灵脉。'.repeat(
        10,
      );
    const tailBase = '末句：林渊收起测星罗盘，独自踏上前往外环遗迹的石阶。';
    const base = `${headBase}${middle}${tailBase}`;
    expect(base.length).toBeGreaterThan(600);

    const headMain = '第一句：北境星门在血月子夜轰然开启，守门长老熄灭了青铜古灯。';
    const tailBranch = '末句：林渊握紧断剑并收起测星罗盘，与苏晴并肩踏上外环遗迹的石阶。';
    const main = `${headMain}${middle}${tailBase}`;
    const branch = `${headBase}${middle}${tailBranch}`;

    const res = mergeTextCharLevelThreeWay(base, main, branch);
    expect(res.ok).toBe(true);
    expect(res.strategy).toBe('char_auto_merged');
    expect(res.conflicts).toHaveLength(0);
    expect(res.autoMergedHunkCount).toBeGreaterThan(0);
    expect(res.mergedText).toBe(`${headMain}${middle}${tailBranch}`);
  });

  it('extracts a bounded ±512-char MinimalOverlapConflictWindow on true overlap and splices resolution byte-cleanly', () => {
    const farPrefix = `【前文远端哨兵】${'甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥。'.repeat(40)}`;
    const overlapSentence = '核心冲突句：林渊决定独自前往苍穹废墟寻找失落的星核。';
    const farSuffix = `${'春夏秋冬风云雷电霜雪冰露日月星辰山川河海。'.repeat(40)}【后文远端哨兵】`;
    const base = `${farPrefix}${overlapSentence}${farSuffix}`;

    const mainSentence = '核心冲突句：林渊决定留在白塔议会主持防御阵法。';
    const branchSentence = '核心冲突句：林渊决定立即潜入深渊裂隙摧毁敌军祭坛。';
    const main = `${farPrefix}${mainSentence}${farSuffix}`;
    const branch = `${farPrefix}${branchSentence}${farSuffix}`;

    const res = mergeTextCharLevelThreeWay(base, main, branch);
    expect(res.ok).toBe(false);
    expect(res.strategy).toBe('conflict');
    expect(res.conflicts).toHaveLength(1);
    const w = res.conflicts[0]!;
    expect(w.prefixContext.length).toBeLessThanOrEqual(DEFAULT_MINIMAL_CONFLICT_WINDOW_CHARS);
    expect(w.suffixContext.length).toBeLessThanOrEqual(DEFAULT_MINIMAL_CONFLICT_WINDOW_CHARS);
    expect(w.prefixContext).not.toContain('【前文远端哨兵】');
    expect(w.suffixContext).not.toContain('【后文远端哨兵】');
    expect(w.mainExcerpt).toContain('白塔议会');
    expect(w.branchExcerpt).toContain('深渊裂隙');

    const fused = '先在白塔议会稳住防线，再派小队潜入深渊裂隙';
    const spliced = applyMinimalWindowResolution(base, main, branch, [
      { index: w.index, replacement: fused },
    ]);
    expect(spliced.ok).toBe(true);
    expect(spliced.remainingConflicts).toHaveLength(0);
    expect(spliced.mergedText.startsWith(farPrefix)).toBe(true);
    expect(spliced.mergedText.endsWith(farSuffix)).toBe(true);
    expect(spliced.mergedText).toContain(fused);
  });

  it('never allows fast-forward to bypass baseLockedSpans even when main === base', () => {
    const lockedBlock = '<!-- LOCKED -->\n世界铁律：绝不允许时间倒流复活亡者。\n<!-- /LOCKED -->';
    const writable = '\n普通设定：北境冬季长达六个月。';
    const base = `${lockedBlock}${writable}`;
    const main = base;

    const tamperBranch = `${lockedBlock.replace('绝不允许', '允许消耗灵石')}${writable}`;
    const blocked = mergeTextCharLevelThreeWay(base, main, tamperBranch, {
      baseLockedSpans: [{ start: 0, end: lockedBlock.length, label: 'comment_fence' }],
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.hasLockedViolation).toBe(true);
    expect(blocked.strategy).toBe('conflict');
    expect(blocked.conflicts).toHaveLength(1);
    expect(blocked.conflicts[0]!.locked).toBe(true);
    expect(blocked.conflicts[0]!.lockLabel).toBe('comment_fence');
    expect(blocked.mergedText).toBe(main);

    const cleanBranch = `${lockedBlock}\n普通设定：北境冬季长达八个月。`;
    const allowed = mergeTextCharLevelThreeWay(base, main, cleanBranch, {
      baseLockedSpans: [{ start: 0, end: lockedBlock.length, label: 'comment_fence' }],
    });
    expect(allowed.ok).toBe(true);
    expect(allowed.hasLockedViolation).toBe(false);
    expect(allowed.strategy).toBe('fast_forward');
    expect(allowed.mergedText).toBe(cleanBranch);

    const appendBranch = `${base}\n追加一句。`;
    const wholeBlocked = mergeTextCharLevelThreeWay(base, main, appendBranch, {
      baseLockedSpans: [{ start: 0, end: base.length, label: 'whole_doc_frontmatter' }],
    });
    expect(wholeBlocked.ok).toBe(false);
    expect(wholeBlocked.hasLockedViolation).toBe(true);
    expect(wholeBlocked.mergedText).toBe(main);
  });

  it('degrades gracefully to sentence/line diff when exceeding maxDiffCells without OOM', () => {
    const sentences = Array.from(
      { length: 120 },
      (_, i) => `第${i + 1}条世界规则记录内容保持稳定。`,
    );
    const base = sentences.join('');
    const mainSentences = [...sentences];
    mainSentences[2] = '第3条世界规则经主干作者精修强化。';
    mainSentences[60] = '第61条世界规则经主干补充前置条件。';
    const branchSentences = [...sentences];
    branchSentences[115] = '第116条世界规则由分支推演补全后果。';

    const hunks = computeBoundedCharDiffHunks(base, mainSentences.join(''), 4_000);
    expect(hunks.length).toBeGreaterThanOrEqual(2);

    const res = mergeTextCharLevelThreeWay(base, mainSentences.join(''), branchSentences.join(''), {
      maxDiffCells: 4_000,
    });
    expect(res.ok).toBe(true);
    expect(res.mergedText).toContain('第3条世界规则经主干作者精修强化。');
    expect(res.mergedText).toContain('第61条世界规则经主干补充前置条件。');
    expect(res.mergedText).toContain('第116条世界规则由分支推演补全后果。');
  });

  it('preserves UTF-16 surrogate pairs in edits and conflict windows', () => {
    const base = '序幕🔥星海远征开始。尾声🌌归航结束。';
    const main = '序幕🔥星海远征正式开始。尾声🌌归航结束。';
    const branch = '序幕🔥星海远征开始。尾声🌌全员归航结束。';
    const merged = mergeTextCharLevelThreeWay(base, main, branch);
    expect(merged.ok).toBe(true);
    expect(merged.mergedText).toBe('序幕🔥星海远征正式开始。尾声🌌全员归航结束。');

    const identical = mergeTextCharLevelThreeWay(base, main, main);
    expect(identical.ok).toBe(true);
    expect(identical.strategy).toBe('identical');
    expect(identical.autoMergedHunkCount).toBe(0);

    // Surrogate boundary inside contextWindowChars = 3
    const sBase = '🔥🚀✨目标核心词🔥🚀✨';
    const sMain = '🔥🚀✨主干改词🔥🚀✨';
    const sBranch = '🔥🚀✨分支改词🔥🚀✨';
    const sRes = mergeTextCharLevelThreeWay(sBase, sMain, sBranch, { contextWindowChars: 3 });
    expect(sRes.ok).toBe(false);
    const c = sRes.conflicts[0]!;
    expect(c.prefixContext.includes('\uFFFD')).toBe(false);
    expect(c.suffixContext.includes('\uFFFD')).toBe(false);
  });

  it('preserveAuthorEditsOnRederive preserves non-overlapping author edits and flags overlaps', () => {
    const base = '角色林渊出身北境寒门，性格冷静克制，曾任舰队首席机械师，左手留有旧伤。';
    const authorEdited =
      '角色林渊出身北境望族旁支，性格冷静克制，曾任舰队首席机械师，左手留有旧伤。';
    const rederivedDisjoint =
      '角色林渊出身北境寒门，性格冷静克制，曾任舰队首席机械师，左手留有旧伤且在第3章觉醒星辉共鸣。';

    const okRes = preserveAuthorEditsOnRederive(base, authorEdited, rederivedDisjoint);
    expect(okRes.status).toBe('preserved');
    expect(okRes.mergedText).toContain('北境望族旁支');
    expect(okRes.mergedText).toContain('在第3章觉醒星辉共鸣');

    const rederivedOverlap =
      '角色林渊出身南境商贾之家，性格冷静克制，曾任舰队首席机械师，左手留有旧伤。';
    const conflictRes = preserveAuthorEditsOnRederive(base, authorEdited, rederivedOverlap);
    expect(conflictRes.status).toBe('conflict_needs_review');
    expect(conflictRes.conflicts).toHaveLength(1);
    expect(conflictRes.conflicts![0]!.mainExcerpt).toContain('望族旁支');
    expect(conflictRes.conflicts![0]!.branchExcerpt).toContain('南境商贾');
  });

  it('symmetrically flags conflicts between a pure insert [p,p) and a replacement [p,q) at the same offset', () => {
    const base = '甲乙丙丁戊';
    const pureInsertAt2 = '甲乙【插】丙丁戊';
    const replace2To4 = '甲乙新段戊';

    const forward = mergeTextCharLevelThreeWay(base, pureInsertAt2, replace2To4);
    const reverse = mergeTextCharLevelThreeWay(base, replace2To4, pureInsertAt2);
    expect(forward.ok).toBe(false);
    expect(reverse.ok).toBe(false);
    expect(forward.conflicts).toHaveLength(1);
    expect(reverse.conflicts).toHaveLength(1);
  });
});
