import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GENRE_TAXONOMY, findGenreAxisOfValue, findGenreValueOfTag } from '../src';

// ─────────────────────────────────────────────────────────────────────────────
// Story 9.4 W1：类型库五轴数据形状测试。
// 钉四件事：①五轴齐全；②playbookRef 指向真实 playbook id（读 resources 目录防漂移）
// 且全映射；③词表值与 aliases 无跨轴重复（findGenreAxisOfValue 首命中即权威的前提；
// 同轴值族共享 alias 合法——CR-10 玄幻/仙侠 同指 playbook-xianxia，轴归属不变）；④
// findGenreAxisOfValue 命中/trim 边界/大小写归一/miss（miss = 词表外自由值合法，先验
// 非门禁的数据面表达）。
// ─────────────────────────────────────────────────────────────────────────────

const PLAYBOOK_DIR = fileURLToPath(
  new URL('../../../apps/desktop/client/shell/resources/craft-kb/playbook', import.meta.url),
);

// CR-11（9.4 CR 批）：跨包读 shell resources 是环境耦合面——目录缺席（精简 checkout / 包隔离
// CI）时整文件崩不可接受。existsSync 守卫 + describe.skipIf + 单行说明（跳过非失败）。
const playbookDirExists = existsSync(PLAYBOOK_DIR);
if (!playbookDirExists) {
  console.warn(
    '[genre-taxonomy.test] bundled playbook 目录缺席 → playbookRef 映射组跳过（existsSync 守卫，非失败）',
  );
}

/** 读取 bundled playbook 目录全部 frontmatter id（真实 id 集，防词表与 playbook 漂移）。 */
function readBundledPlaybookIds(): Set<string> {
  const ids = new Set<string>();
  for (const file of readdirSync(PLAYBOOK_DIR)) {
    if (!file.endsWith('.md')) continue;
    const raw = readFileSync(`${PLAYBOOK_DIR}/${file}`, 'utf8');
    const m = raw.match(/^id:\s*(\S+)\s*$/m);
    if (m) ids.add(m[1]);
  }
  return ids;
}

describe('genre-taxonomy 五轴形态', () => {
  it('五轴齐全且次序稳定（domain/orientation/creation/trope/style）', () => {
    expect(GENRE_TAXONOMY.map((a) => a.key)).toEqual([
      'domain',
      'orientation',
      'creation',
      'trope',
      'style',
    ]);
  });

  it('每轴 label 非空 + pickHint 值域合法（取向/创作性质 = few 单选语义）', () => {
    for (const axis of GENRE_TAXONOMY) {
      expect(axis.label.trim().length, `${axis.key} label 不得为空`).toBeGreaterThan(0);
      expect(['many', 'few']).toContain(axis.pickHint);
    }
    expect(GENRE_TAXONOMY.find((a) => a.key === 'orientation')?.pickHint).toBe('few');
    expect(GENRE_TAXONOMY.find((a) => a.key === 'creation')?.pickHint).toBe('few');
  });

  it('每值 value 非空且无首尾空白', () => {
    for (const axis of GENRE_TAXONOMY) {
      expect(axis.values.length, `${axis.key} 轴至少一个值`).toBeGreaterThan(0);
      for (const entry of axis.values) {
        expect(entry.value.length, `${axis.key}/${entry.value} value 不得为空`).toBeGreaterThan(0);
        expect(entry.value, `${axis.key}/${entry.value} value 不得含首尾空白`).toBe(
          entry.value.trim(),
        );
      }
    }
  });

  it('词表值与 aliases 无跨轴重复（跨轴碰撞会让首命中归属失去权威性）', () => {
    const seen = new Map<string, string>();
    for (const axis of GENRE_TAXONOMY) {
      for (const entry of axis.values) {
        for (const term of [entry.value, ...(entry.aliases ?? [])]) {
          const prev = seen.get(term);
          // CR-10：同轴值族共享 alias 合法（玄幻仙侠 挂 玄幻/仙侠——同 playbook-xianxia 复合域，
          // 轴归属同为 domain 不损首命中权威）；跨轴重复才是权威性破缺。
          expect(
            prev === undefined || prev === axis.key,
            `「${term}」跨轴重复（${prev ?? ''} 与 ${axis.key}）——首命中归属失去权威性`,
          ).toBe(true);
          seen.set(term, axis.key);
        }
      }
    }
    // 全局词汇量下限（首批 ≈37 值 + 14 aliases——防未来误删成空壳）
    expect(seen.size).toBeGreaterThanOrEqual(45);
  });
});

describe.skipIf(!playbookDirExists)('genre-taxonomy playbookRef 映射', () => {
  const playbookIds = playbookDirExists ? readBundledPlaybookIds() : new Set<string>();

  it('bundled playbook 目录非空（测试基线自证；CR-11：不锁总数——策展可扩，只钉有料）', () => {
    expect(playbookIds.size).toBeGreaterThanOrEqual(1);
  });

  it('全部 playbookRef 指向真实 playbook id 且仅出现在 domain/trope 双轴（CR-11：全映射断言动态对实际 id 集）', () => {
    const referenced = new Set<string>();
    for (const axis of GENRE_TAXONOMY) {
      for (const entry of axis.values) {
        if (!entry.playbookRef) continue;
        expect(
          playbookIds.has(entry.playbookRef),
          `${entry.value} 的 playbookRef「${entry.playbookRef}」不在 bundled playbook id 集中`,
        ).toBe(true);
        expect(
          ['domain', 'trope'],
          `${entry.value} 挂 playbookRef 但不在 domain/trope 轴`,
        ).toContain(axis.key);
        referenced.add(entry.playbookRef);
      }
    }
    // 全映射（每件题材 playbook 至少被一个题材值引用）——对实际 id 集断言，加题材 playbook 不用改测试；
    // 跨题材通用工作流/训练手册不归属单一题材轴，在此显式列明。
    const NON_GENRE_WORKFLOW_PLAYBOOK_IDS = new Set(['screenwriting-training-writers-room']);
    for (const id of playbookIds) {
      if (NON_GENRE_WORKFLOW_PLAYBOOK_IDS.has(id)) continue;
      expect(referenced.has(id), `playbook「${id}」无任何题材值引用（全映射破缺）`).toBe(true);
    }
    // taxonomy 侧也须有引用面（非空防「删光 playbookRef 全跳过」假绿）。
    expect(referenced.size).toBeGreaterThanOrEqual(1);
  });
});

describe('findGenreAxisOfValue', () => {
  it('词表值命中所属轴', () => {
    expect(findGenreAxisOfValue('玄幻')).toBe('domain');
    expect(findGenreAxisOfValue('言情')).toBe('domain');
    expect(findGenreAxisOfValue('言情BG')).toBe('orientation');
    expect(findGenreAxisOfValue('同人')).toBe('creation');
    expect(findGenreAxisOfValue('规则怪谈')).toBe('trope');
    expect(findGenreAxisOfValue('爽文')).toBe('style');
  });

  it('aliases 同规则命中（含旧 quick-pick 复合值归位）', () => {
    expect(findGenreAxisOfValue('玄幻仙侠')).toBe('domain');
    expect(findGenreAxisOfValue('都市职场')).toBe('domain');
    expect(findGenreAxisOfValue('衍生')).toBe('creation');
    expect(findGenreAxisOfValue('耽美')).toBe('orientation');
    expect(findGenreAxisOfValue('诸天无限')).toBe('trope');
  });

  it('trim 后匹配（首尾空白容忍）', () => {
    expect(findGenreAxisOfValue('  玄幻')).toBe('domain');
    expect(findGenreAxisOfValue('爽文\t')).toBe('style');
    expect(findGenreAxisOfValue(' \t 同人 \n ')).toBe('creation');
  });

  it('CR-9：大小写不敏感（拉丁 alias bg/BG/gl 与用户手输任意大小写归一命中）', () => {
    expect(findGenreAxisOfValue('bg')).toBe('orientation');
    expect(findGenreAxisOfValue('BG')).toBe('orientation');
    expect(findGenreAxisOfValue('Bg')).toBe('orientation');
    expect(findGenreAxisOfValue('gl')).toBe('orientation');
  });

  it('词表外自由值 miss 返 undefined 不抛错（先验非门禁：自由值合法）', () => {
    expect(findGenreAxisOfValue('自创脑洞题材')).toBeUndefined();
    expect(findGenreAxisOfValue('都市修真传奇')).toBeUndefined();
  });

  it('空串与纯空白 miss', () => {
    expect(findGenreAxisOfValue('')).toBeUndefined();
    expect(findGenreAxisOfValue('   ')).toBeUndefined();
  });
});

// ── E9.5 CR 批 CR-5：富查询单源（findGenreValueOfTag = 匹配本体，轴查询是其窄投影）──
// 钉三件事：①富查询返回轴 key + 轴 label + 值本体 + playbookRef 全语境（消费方
// methodologyRecommendation 考卷语境一次拿到，不再平行复刻匹配算法）；②非 domain 轴
// 命中无 playbookRef 键；③全词表对拍——findGenreAxisOfValue 与富查询轴投影恒一致
//（单源性的机械表达，防两函数漂移）。──

describe('findGenreValueOfTag（CR-5 富查询）', () => {
  it('domain 轴命中：轴 + 轴 label + 值 + playbookRef 全语境', () => {
    expect(findGenreValueOfTag('都市')).toEqual({
      axis: 'domain',
      axisLabel: '题材域',
      value: '都市',
      playbookRef: 'playbook-urban',
    });
  });

  it('非 domain 轴命中：无 playbookRef 键（条件展开，非 undefined 值）', () => {
    const hit = findGenreValueOfTag('爽文');
    expect(hit).toEqual({ axis: 'style', axisLabel: '风格强调', value: '爽文' });
    expect(hit && 'playbookRef' in hit).toBe(false);
  });

  it('alias 命中返回归属值本体（玄幻仙侠 → 首命中 玄幻 值，playbook 复合域锚在）', () => {
    const hit = findGenreValueOfTag('玄幻仙侠');
    expect(hit?.axis).toBe('domain');
    expect(hit?.value).toBe('玄幻');
    expect(hit?.playbookRef).toBe('playbook-xianxia');
  });

  it('trim / 大小写归一 / 空白与词表外 miss——与轴查询同语义', () => {
    expect(findGenreValueOfTag('  bg')?.axis).toBe('orientation');
    expect(findGenreValueOfTag('BG')?.axisLabel).toBe('取向');
    expect(findGenreValueOfTag('自创脑洞题材')).toBeUndefined();
    expect(findGenreValueOfTag('')).toBeUndefined();
    expect(findGenreValueOfTag('   ')).toBeUndefined();
  });

  it('CR-5 单源对拍：全词表（values ∪ aliases）上 findGenreAxisOfValue === 富查询轴投影', () => {
    let checked = 0;
    for (const axis of GENRE_TAXONOMY) {
      for (const entry of axis.values) {
        for (const term of [entry.value, ...(entry.aliases ?? [])]) {
          expect(findGenreAxisOfValue(term)).toBe(findGenreValueOfTag(term)?.axis);
          checked += 1;
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(45); // 与跨轴唯一性测试同下限（防空壳对拍假绿）
  });
});
