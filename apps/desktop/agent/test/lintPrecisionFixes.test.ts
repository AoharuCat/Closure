import { describe, expect, it } from 'vitest';
import { getLintEngine } from '../src/lint/lintEngine';

const FILLER_PARAGRAPH =
  '风雪顺着砖缝灌进值班室，铁炉里的煤块塌下去半截，账本上的铅笔字被指腹磨淡了两行。走廊那头传来巡哨踩碎冰壳的步子，停在门外，又往前去了。';

function buildFiller(chars: number): string {
  const chunks: string[] = [];
  let len = 0;
  while (len < chars) {
    chunks.push(FILLER_PARAGRAPH);
    len += FILLER_PARAGRAPH.length + 1;
  }
  return chunks.join('\n');
}

describe('EFF-09 · L1 static anti-cliche lint precision calibration', () => {
  it('eliminates Ch01-pattern false positives on grounded military/medical/physical prose', async () => {
    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    const prose = [
      '他抬起生着暗红冻疮的左耳凑近听筒，桌角按在纸角的手掌压实，等信号杂音停住。',
      '蓝纹从右锁骨往脊椎导流口蔓延，他曲起指节轻敲晶管卡座，管壁上覆着一层异常的发蓝白霜。',
      '炉口升起一缕淡青烟。他把门闩彻底插进铁槽里，转身检查背脊贴着的那块护板。',
      '屋里静了下来，他咳了两声，喉咙里干得冒火，低哼一声没再说话。',
      buildFiller(2400),
      '天亮前，外头的风雪彻底停了。',
    ].join('\n');

    const report = engine!.scanText(prose, { chapterId: 'ch01-grounded-fp' });
    const hits = report.issues.map((i) => ({ ruleId: i.ruleId, match: i.match }));

    expect(
      hits.filter((h) => h.ruleId === 'cn.color-description.purple-dark-color-modifier'),
    ).toEqual([]);
    expect(hits.filter((h) => h.ruleId === 'jargon-engineer-debug' && h.match === '压实')).toEqual(
      [],
    );
    expect(hits.filter((h) => h.ruleId === 'cn.vocabulary.body.spine-column')).toEqual([]);
    expect(hits.filter((h) => h.ruleId === 'cn.vocabulary.body.finger-segment')).toEqual([]);
    expect(hits.filter((h) => h.match === '一层' || h.match === '一缕')).toEqual([]);
    expect(
      hits.filter(
        (h) => h.ruleId === 'cn.modifier.stacked-degree-adverbs' && h.match.startsWith('彻底'),
      ),
    ).toEqual([]);
    expect(hits.filter((h) => h.ruleId.startsWith('cn.sound.once.'))).toEqual([]);
    expect(hits.filter((h) => h.ruleId === 'cn.vocabulary.body.back-ridge')).toEqual([]);
    expect(hits.filter((h) => h.ruleId === 'cn.vocabulary.body.throat-inside')).toEqual([]);
  });

  it('keeps all 5 Ch01-pattern true AI-slop hits caught', async () => {
    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    const prose = [
      '他的嘴角不易察觉地抽了一下，握着茶杯的手微微发颤。',
      '说话间，他尾音夹着一丝焦躁，神色看不出端倪。',
      '屋里的人都没动。',
      '炉火把影子拉长在木墙上。',
      '窗外的雨丝斜斜打在玻璃上。',
      '片刻后他又开口，语气拖着一丝试探。',
      '这并非零件松动，而是整套阀门从根子上就歪了。',
    ].join('\n');

    const report = engine!.scanText(prose, { chapterId: 'ch01-true-slop' });
    const ruleIds = new Set(report.issues.map((i) => i.ruleId));
    const matches = report.issues.map((i) => i.match);

    expect(
      ruleIds.has('cn.modifier.imperceptible-adverb') ||
        matches.some((m) => m.includes('不易察觉')),
    ).toBe(true);
    expect(matches.some((m) => m.startsWith('微微'))).toBe(true);
    expect(report.issues.filter((i) => i.match.startsWith('一丝')).length).toBeGreaterThanOrEqual(
      2,
    );
    expect(
      report.issues.some(
        (i) =>
          i.ruleId === 'cn.sentence.compound.contrastive-turn-preface' && i.match.includes('并非'),
      ),
    ).toBe(true);
  });

  it('still catches genuine jargon/cliche/high-density misuse for every relaxed rule', async () => {
    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    const prose = [
      '🚀部门要进一步压实责任，压实指标口径。',
      '他的指尖沿着脊椎缓缓下滑，让她背脊发凉。',
      '他攥紧拳头，指节发白，喉咙里溢出一声低哑闷哼。',
      '她眼底带着一丝笑意，整个人彻底慌了，彻底乱了阵脚，彻底失去了分寸。',
      '他冷哼一声，转身又哼了一声，随后叹了一声。',
    ].join('\n');

    const report = engine!.scanText(prose, { chapterId: 'ch01-true-misuse' });
    const hasRule = (ruleId: string, substr?: string) =>
      report.issues.some((i) => i.ruleId === ruleId && (!substr || i.match.includes(substr)));

    expect(hasRule('jargon-engineer-debug', '压实')).toBe(true);
    expect(hasRule('cn.vocabulary.body.spine-column', '脊椎')).toBe(true);
    expect(hasRule('cn.vocabulary.body.back-ridge', '背脊')).toBe(true);
    expect(hasRule('cn.vocabulary.body.finger-segment', '指节')).toBe(true);
    expect(hasRule('cn.vocabulary.body.throat-inside', '喉咙里')).toBe(true);
    expect(hasRule('cn.modifier.measure.specific-measure-word', '一丝')).toBe(true);
    expect(hasRule('cn.modifier.stacked-degree-adverbs', '彻底')).toBe(true);
    expect(report.issues.some((i) => i.ruleId.startsWith('cn.sound.once.'))).toBe(true);
  });

  it('handles overlapping sound-once rules without double-counting distant isolated occurrences', async () => {
    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    const prose = [
      '他低哼一声，把信封塞进口袋。',
      buildFiller(900),
      '过了许久，他又低哼一声，合上了窗户。',
    ].join('\n');

    const report = engine!.scanText(prose, { chapterId: 'ch01-sound-once-dedup' });
    expect(report.issues.filter((i) => i.ruleId.startsWith('cn.sound.once.'))).toEqual([]);
  });

  it('keeps pure purple-prose dark-red modifiers caught when detached from physical/medical nouns', async () => {
    const engine = await getLintEngine();
    expect(engine).not.toBeNull();

    const report = engine!.scanText('他整个人泛起暗红色，眼神直直盯着她。', {
      chapterId: 'ch01-color-misuse',
    });
    expect(
      report.issues.some((i) => i.ruleId === 'cn.color-description.purple-dark-color-modifier'),
    ).toBe(true);
  });
});
