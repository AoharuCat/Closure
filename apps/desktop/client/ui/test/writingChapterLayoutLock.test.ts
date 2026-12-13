import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 章行两行布局 CSS 源码锁（CR-PC-A1，Phase C 增量审核）。
 *
 * 10-02 真机发现 #1 修复的机制本体（`.writing-chapter` flex-wrap 换行容器 +
 * `.writing-chapter-open` basis 100% 首行独占）在 jsdom 里无 computed-style 断言
 * 面——writingPage.test.tsx 的 DOM 契约测试只锁换行的**前提**（点在钮内、徽标为
 * 平级兄弟），CSS 声明回退时该测试照绿、真机发现 #1 会无声回归。按仓库既定解法
 * （structureCssLock / toastLayerLock 源码锁先例）直接读 writing.css 锁定
 * canonical 规则 + 负断言防单值回魂。
 */

const cssPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../src/features/writing/writing.css',
);
const rawCss = readFileSync(cssPath, 'utf8');
/** 剥掉块注释后的规则体定位面（防注释里的字样误中/鬼影规则）。 */
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

/** 取选择器规则块体（浅层匹配——writing.css 无嵌套选择器块）。
 * `(?:^|\})\s*` 前置闸（CR-PC-TF-1）：只绑顶层独立规则，未来若出现
 * `.foo .writing-chapter { … }` 后代/限定变体排在前面的写法时，首中匹配
 * 不会静默绑到变体块上（变体前面既非行首也非 `}`，直接不匹配）。 */
function ruleBlock(selector: string): string {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`(?:^|\\})\\s*${esc}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : '';
}

describe('writing.css 章行两行布局源码锁（10-02 真机发现 #1，CR-PC-A1）', () => {
  it('.writing-chapter 是换行容器：flex-wrap wrap + 行距 row-gap', () => {
    const block = ruleBlock('.writing-chapter');
    expect(block).not.toBe('');
    expect(block).toMatch(/display:\s*flex/);
    expect(block).toContain('flex-wrap: wrap');
    expect(block).toContain('row-gap: 2px');
  });

  it('.writing-chapter-open 独占首行：flex 1 1 100%（basis 100% 强制自身换行到行首）', () => {
    const block = ruleBlock('.writing-chapter-open');
    expect(block).not.toBe('');
    expect(block).toContain('flex: 1 1 100%');
    // 负断言：单值/短 flex 回退（真机发现 #1 的原缺陷形态——徽标 nowrap 挤章名）
    // 会静默丢掉 basis，独占首行机制消失。块体提取已剥 `}`，只可能出现 `;` 收尾
    // （CR-PC-TF-6：删不可达的 `}` 分支，防线如实落在正断言上）。
    expect(block).not.toMatch(/flex:\s*1\s*;/);
    expect(block).not.toMatch(/flex-basis:\s*(?!100%)\b/);
  });

  it('两行布局配套前提仍在：徽标/重提取不缩不折（nowrap，三成员全锁）', () => {
    // 徽标族若可缩可折，次行 meta 流会被压回与章名同行——发现 #1 的另一面。
    // 三成员 stale/pending/reextract 全部入锁（CR-PC-TF-3：pending 同族不得缺席）。
    const badges =
      ruleBlock('.writing-chapter-stale') +
      ruleBlock('.writing-chapter-pending') +
      ruleBlock('.writing-chapter-reextract');
    expect(badges).toContain('white-space: nowrap');
    // 章名截断属性（min-width:0 + ellipsis）保留——两行布局下截断行为不变
    // （CR-PC-TF-4：注释与断言对齐，此处锁这两断）。
    const title = ruleBlock('.writing-chapter-title');
    expect(title).toContain('min-width: 0');
    expect(title).toContain('text-overflow: ellipsis');
  });
});
